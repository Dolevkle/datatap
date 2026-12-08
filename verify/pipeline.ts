import type { Resource } from "datatap";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { integer, options, positionals } from "./options.ts";
import { isNumber, isString, read } from "./read.ts";
import { seedSource, sourceRowCounts, sourceTarget } from "./sql-source/database.ts";
import type { SourceTarget } from "./sql-source/database.ts";
import { START } from "./shop.fixture.ts";
import { targets } from "./targets/index.ts";

const POSITION = Symbol.for("@datatap/core/position");
const DESTINATION_USAGE = targets.map((target) => target.usage).join(" | ");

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

const openTarget = async () => {
  for (const target of targets) {
    const opened = await target.open(options);

    if (opened !== undefined) {
      return { target, ...opened };
    }
  }

  console.error(`Pass ${DESTINATION_USAGE}`);
  return process.exit(2);
};

const sqlResources = async (target: SourceTarget): Promise<ReadonlyArray<Resource>> => {
  const pageSize = integer("page-size", options["page-size"]);
  const source =
    target.kind === "sqlite"
      ? (await import("datatap/sqlite")).sqliteSource({ path: target.path })
      : target.kind === "duckdb"
        ? (await import("datatap/duckdb")).duckdbSource({ path: target.path })
        : (await import("datatap/postgres")).postgresSource({
            connectionString: target.url,
            schema: target.schema,
          });
  const customers = source.table("customers", {
    write: "replace",
    primaryKey: "id",
    pageSize,
  });
  const orders = source.table("orders", {
    write: "merge",
    primaryKey: "id",
    cursor: { field: "updated_at", start: new Date(START).toISOString() },
    pageSize,
  });

  return [customers, options["no-checkpoints"] ? withoutCheckpoints(orders) : orders].filter(
    (resource) => options.only === undefined || resource.name === options.only,
  );
};

const run = async () => {
  const sqlSource = sourceTarget();

  if (options.api === undefined && sqlSource === undefined) {
    console.error(
      "Pass --api <url printed by serve>, or --source-sqlite <file>, --source-postgres <url> or --source-duckdb <file>",
    );
    process.exit(2);
  }

  const [{ datatap, RunError }, { oauth2ClientCredentials, rest }, { CLIENT_ID }] =
    await Promise.all([import("datatap"), import("datatap/rest"), import("./oauth.server.ts")]);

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
    readonly resources: ReadonlyArray<Resource>;
    readonly signal: AbortSignal;
    readonly tag: "" | "holder-";
    readonly onProgress: (event: { readonly kind: string; readonly resource: string }) => void;
  }

  const attempt = async ({ resources, signal, tag, onProgress }: Attempt) => {
    let failed = false;

    try {
      const result = await datatap({
        destination: await (await openTarget()).destination(),
        batchSize: integer("batch-size", options["batch-size"]),
      }).run(resources, {
        signal,
        fullRefresh: options["full-refresh"],
        deadline:
          options.deadline === undefined ? undefined : integer("deadline", options.deadline),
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

  const controller = new AbortController();
  process.once("SIGTERM", () => {
    console.log("cancel-requested");
    controller.abort();
  });

  const mainAttempt = async () =>
    attempt({
      resources:
        sqlSource === undefined ? mainResources(options.api ?? "") : await sqlResources(sqlSource),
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
  const { target, snapshot: take } = await openTarget();

  return { target, snapshot: await take() };
};

const dump = async () => {
  console.log(JSON.stringify((await snapshot()).snapshot, null, 2));
};

const check = async (step: string | undefined) => {
  const evidence = options.evidence;

  if (step === undefined || evidence === undefined) {
    console.error(`Usage: check <journey>/<step> --evidence DIR (${DESTINATION_USAGE})`);
    process.exit(2);
  }

  const [taken, { checkStep }] = await Promise.all([snapshot(), import("./checks.ts")]);
  const source = sourceTarget();
  const sourceTables = source === undefined ? undefined : await sourceRowCounts(source);
  const prefix = step.replace("/", "-");

  writeFileSync(
    join(evidence, `${prefix}.dump.json`),
    `${JSON.stringify(taken.snapshot, null, 2)}\n`,
  );

  const { results, notes } = checkStep(taken.target, step, {
    destination: taken.target.name,
    snapshot: taken.snapshot,
    sourceTables,
    previousLoadIds: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

      return (read(Array.isArray, stored, "tables", table, "loadIds") ?? []).filter(isString);
    },
    previousRows: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
      const rows = read(isNumber, stored, "tables", table, "rows");

      return rows === undefined
        ? undefined
        : rows + (read(isNumber, stored, "tables", table, "pendingRows") ?? 0);
    },
    previousProgressLoadId: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

      return read(isString, stored, "state", table, "progress", "loadId");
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
  const { serve } = await import("./server.ts");

  serve();
} else if (command === "run") {
  await run();
} else if (command === "seed-source") {
  const target = sourceTarget();

  if (target === undefined) {
    console.error(
      "Usage: seed-source (--source-sqlite FILE | --source-postgres URL [--source-schema NAME] | --source-duckdb FILE) [--orders N] [--touch K] [--grow K]",
    );
    process.exit(2);
  }

  await seedSource(
    target,
    integer("orders", options.orders),
    integer("touch", options.touch),
    integer("grow", options.grow),
  );
} else if (command === "targets") {
  const runs = targets.flatMap((target) => target.runs);

  for (const { name, flag, at, extra = "" } of [
    ...runs.filter((run) => "file" in run.at),
    ...runs.filter((run) => "service" in run.at),
  ]) {
    console.log(
      ("file" in at
        ? [name, "", "", flag, at.file, extra]
        : [name, at.service, at.urlEnv, flag, "", extra]
      ).join("|"),
    );
  }
} else if (command === "dump") {
  await dump();
} else if (command === "check") {
  await check(positionals[1]);
} else if (command === "wait-blocked") {
  const { waitBlocked } = await import("./postgres-admin.ts");

  await waitBlocked(options.postgres);
} else if (command === "drop-idle") {
  const { dropIdleTransactions } = await import("./postgres-admin.ts");

  await dropIdleTransactions(options.postgres);
} else if (command === "hold-commits") {
  const { holdCommits } = await import("./hold-commits.ts");

  await holdCommits(options);
} else if (command === "hold-moves") {
  const { holdMoves } = await import("./clickhouse/hold-moves.ts");

  await holdMoves(options);
} else if (command === "create-database") {
  const { createDatabase } = await import("./clickhouse/target.ts");

  await createDatabase(options);
} else if (command === "create-bucket") {
  const { createBucket } = await import("./filesystem.ts");

  await createBucket(options);
} else {
  console.error(
    "Usage: node verify/pipeline.ts serve|run|seed-source|targets|dump|check|wait-blocked|drop-idle|hold-commits|hold-moves|create-database|create-bucket [options]",
  );
  process.exitCode = 2;
}
