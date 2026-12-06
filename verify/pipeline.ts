import { datatap, RunError } from "datatap";
import type { Resource } from "datatap";
import { duckdb } from "datatap/duckdb";
import { postgres } from "datatap/postgres";
import { oauth2ClientCredentials, rest } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { checkStep } from "./checks.ts";
import {
  createBucket,
  filesystemDestination,
  filesystemTarget,
  snapshotFilesystem,
} from "./filesystem.ts";
import { holdCommits } from "./hold-commits.ts";
import { CLIENT_ID } from "./oauth.server.ts";
import { fileFormat, integer, options, positionals } from "./options.ts";
import { dropIdleTransactions, waitBlocked } from "./postgres-admin.ts";
import { serve } from "./server.ts";
import { START } from "./shop.fixture.ts";
import { isNumber, isString, read } from "./read.ts";
import { snapshotDuckdb, snapshotPostgres, snapshotSqlite } from "./snapshot.ts";

const target = filesystemTarget(options);
const format = fileFormat(options.format);

const destination = () => {
  if (target !== undefined) {
    return filesystemDestination(target, format);
  }

  if (options.sqlite !== undefined) {
    return sqlite({
      path: options.sqlite,
      busyTimeoutMs:
        options["busy-timeout-ms"] === undefined
          ? undefined
          : integer("busy-timeout-ms", options["busy-timeout-ms"]),
    });
  }

  if (options.postgres !== undefined) {
    return postgres({ connectionString: options.postgres, schema: options.schema });
  }

  if (options.duckdb !== undefined) {
    return duckdb({ path: options.duckdb });
  }

  console.error(
    "Pass --sqlite <file>, --postgres <url>, --duckdb <file>, --filesystem <dir> or --s3 <endpoint> --bucket <name>",
  );
  return process.exit(2);
};

const POSITION = Symbol.for("@datatap/core/position");

const withoutCheckpoints = (source: Resource): Resource => ({
  ...source,
  async *load(context) {
    for await (const item of source.load(context)) {
      if (!(POSITION in item)) {
        yield item;
      }
    }
  },
});

const shopResources = (api: string) => {
  const dropped =
    options["drop-customer"] === undefined
      ? undefined
      : integer("drop-customer", options["drop-customer"]);
  const shop = rest({
    baseUrl: api,
    auth: options.oauth2
      ? oauth2ClientCredentials({
          tokenUrl: `${api}/oauth/token`,
          clientId: CLIENT_ID,
          clientSecret: options["client-secret"],
        })
      : undefined,
    paginate: "link-header",
    retry: { maxRetries: 0 },
    concurrency: integer("concurrency", options.concurrency),
  });
  const cursor = { field: "updated_at", param: "since", start: new Date(START).toISOString() };
  const customers = shop.resource("customers", {
    write: "replace",
    primaryKey: "id",
    filter: dropped === undefined ? undefined : (row) => row["id"] !== dropped,
  });
  const orders = shop.resource("orders", {
    write: "merge",
    primaryKey: "id",
    cursor,
  });
  const backfill = shop.resource("orders", {
    write: "merge",
    primaryKey: "id",
    cursor: { field: "updated_at", param: "since" },
    window: options.windows
      ? {
          from: "updated_gte",
          to: "updated_lt",
          start: new Date(START),
          size: { days: 30 },
        }
      : undefined,
  });
  const search = shop.resource("orders", {
    path: "orders/search",
    method: "POST",
    body: { limit: 25 },
    dataPath: "results",
    paginate: { type: "cursor", path: "paging.next.after", param: "after" },
    write: "merge",
    primaryKey: "id",
    cursor,
  });
  const notes = shop.resource("notes", {
    path: "customers/{id}/notes",
    parent: customers,
    include: ["id"],
    write: "merge",
    primaryKey: "id",
    cursor,
  });

  return {
    customers,
    orders: options["no-start"] || options.windows ? backfill : orders,
    search,
    notes,
  };
};

const mainResources = (api: string) => {
  const { customers, orders, search, notes } = shopResources(api);
  const loaded = options.search ? search : orders;

  return (
    options.notes
      ? [customers, notes]
      : [customers, options["no-checkpoints"] ? withoutCheckpoints(loaded) : loaded]
  ).filter((resource) => options.only === undefined || resource.name === options.only);
};

const holderResources = (api: string) => {
  const { customers, orders } = shopResources(api);

  return [customers, withoutCheckpoints(orders)];
};

interface Attempt {
  readonly resources: ReturnType<typeof mainResources>;
  readonly signal: AbortSignal;
  readonly tag: "" | "holder-";
  readonly onProgress: (event: { readonly kind: string; readonly resource: string }) => void;
}

const attempt = async ({ resources, signal, tag, onProgress }: Attempt) => {
  let failed = false;

  try {
    const result = await datatap({
      destination: destination(),
      batchSize: integer("batch-size", options["batch-size"]),
    }).run(resources, {
      signal,
      fullRefresh: options["full-refresh"],
      deadline: options.deadline === undefined ? undefined : integer("deadline", options.deadline),
      onProgress: (event) => {
        console.log(`${tag}progress ${JSON.stringify(event)}`);
        onProgress(event);
      },
    });

    console.log(`${tag}result ${JSON.stringify(result)}`);
  } catch (error) {
    if (!(error instanceof RunError)) {
      throw error;
    }

    failed = true;
    console.log(
      `${tag}run-error ${JSON.stringify({ message: error.message, kind: error.kind, retryable: error.retryable, hint: error.hint, loadId: error.loadId, resources: error.resources })}`,
    );
  }

  if (tag !== "") {
    console.log(`${tag}exit-status ${failed ? 1 : 0}`);
  }

  return failed;
};

const run = async () => {
  if (options.api === undefined) {
    console.error("Pass --api <url printed by serve>");
    process.exit(2);
  }

  const controller = new AbortController();
  process.once("SIGTERM", () => {
    console.log("cancel-requested");
    controller.abort();
  });

  const mainAttempt = () =>
    attempt({
      resources: mainResources(options.api ?? ""),
      signal: controller.signal,
      tag: "",
      onProgress: () => {},
    });

  if (options["hold-api"] === undefined) {
    const startedAt = Date.now();
    const failed = await mainAttempt();

    console.log(`wall-clock-ms ${Date.now() - startedAt}`);
    process.exitCode = failed ? 1 : 0;
    return;
  }

  const holding = Promise.withResolvers<void>();
  const holder = attempt({
    resources: holderResources(options["hold-api"]),
    signal: new AbortController().signal,
    tag: "holder-",
    onProgress: (event) => {
      if (event.kind === "batch-loaded" && event.resource === "orders") {
        holding.resolve();
      }
    },
  }).finally(holding.resolve);

  await holding.promise;

  const [mainFailed] = await Promise.all([mainAttempt(), holder]);

  process.exitCode = mainFailed ? 1 : 0;
};

const snapshot = async () => {
  if (target !== undefined) {
    return { destination: "filesystem" as const, snapshot: await snapshotFilesystem(target) };
  }

  if (options.sqlite !== undefined) {
    return { destination: "sqlite" as const, snapshot: snapshotSqlite(options.sqlite) };
  }

  if (options.postgres !== undefined) {
    return {
      destination: "postgres" as const,
      snapshot: await snapshotPostgres(options.postgres, options.schema),
    };
  }

  if (options.duckdb !== undefined) {
    return { destination: "duckdb" as const, snapshot: await snapshotDuckdb(options.duckdb) };
  }

  console.error(
    "Pass --sqlite <file>, --postgres <url>, --duckdb <file>, --filesystem <dir> or --s3 <endpoint> --bucket <name>",
  );
  return process.exit(2);
};

const dump = async () => {
  console.log(JSON.stringify((await snapshot()).snapshot, null, 2));
};

const check = async (step: string | undefined) => {
  const evidence = options.evidence;

  if (step === undefined || evidence === undefined) {
    console.error(
      "Usage: check <journey>/<step> --evidence DIR (--sqlite FILE | --postgres URL | --duckdb FILE | --filesystem DIR | --s3 URL --bucket NAME)",
    );
    process.exit(2);
  }

  const taken = await snapshot();
  const prefix = step.replace("/", "-");

  writeFileSync(
    join(evidence, `${prefix}.dump.json`),
    `${JSON.stringify(taken.snapshot, null, 2)}\n`,
  );

  const { results, notes } = checkStep(step, {
    ...taken,
    previousLoadIds: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

      return (read(Array.isArray, stored, "tables", table, "loadIds") ?? []).filter(isString);
    },
    previousRows: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

      return read(isNumber, stored, "tables", table, "rows");
    },
    log: (name) => {
      const path = join(evidence, `${name}.log`);

      return existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
    },
  });

  for (const result of results) {
    console.log(
      result.pass
        ? `PASS ${result.name}`
        : `FAIL ${result.name}: expected ${result.expected}, got ${result.actual}`,
    );
  }

  for (const note of notes) {
    console.log(note);
  }

  process.exitCode = results.every((result) => result.pass) ? 0 : 1;
};

const command = positionals[0];

if (command === "serve") {
  serve();
} else if (command === "run") {
  await run();
} else if (command === "dump") {
  await dump();
} else if (command === "check") {
  await check(positionals[1]);
} else if (command === "wait-blocked") {
  await waitBlocked(options.postgres);
} else if (command === "drop-idle") {
  await dropIdleTransactions(options.postgres);
} else if (command === "hold-commits") {
  await holdCommits(options);
} else if (command === "create-bucket") {
  await createBucket(options);
} else {
  console.error(
    "Usage: node verify/pipeline.ts serve|run|dump|check|wait-blocked|drop-idle|hold-commits|create-bucket [options]",
  );
  process.exitCode = 2;
}
