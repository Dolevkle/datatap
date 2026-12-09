import type { Destination, Resource } from "datatap";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CLIENT_ID } from "./oauth.server.ts";
import { fileFormat, integer, options, positionals } from "./options.ts";
import { isNumber, isString, read } from "./read.ts";
import { seedSource, sourceRowCounts, sourceTarget } from "./sql-source/database.ts";
import type { SourceTarget } from "./sql-source/database.ts";
import { START } from "./shop.fixture.ts";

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

const closers: Array<() => Promise<void>> = [];

const destination = async (): Promise<Destination> => {
  if (options.filesystem !== undefined || options.s3 !== undefined) {
    const { filesystemDestination, filesystemTarget } = await import("./filesystem.ts");
    const target = filesystemTarget(options);

    if (target !== undefined) {
      return filesystemDestination(target, fileFormat(options.format));
    }
  }

  if (options.sqlite !== undefined) {
    const { sqlite } = await import("datatap/sqlite");

    return sqlite({
      path: options.sqlite,
      busyTimeoutMs:
        options["busy-timeout-ms"] === undefined
          ? undefined
          : integer("busy-timeout-ms", options["busy-timeout-ms"]),
    });
  }

  if (options.postgres !== undefined) {
    const { postgres } = await import("datatap/postgres");

    return postgres({ connectionString: options.postgres, schema: options.schema });
  }

  if (options.duckdb !== undefined) {
    const { duckdb } = await import("datatap/duckdb");

    return duckdb({ path: options.duckdb });
  }

  if (options.clickhouse !== undefined) {
    const { clickhouseDestination, clickhouseTarget } = await import("./clickhouse/target.ts");
    const target = clickhouseTarget(options);

    if (target !== undefined) {
      return clickhouseDestination(target);
    }
  }

  if (options.redis !== undefined) {
    const { redisDestination, redisTarget } = await import("./redis/target.ts");
    const target = redisTarget(options);

    if (target !== undefined) {
      const opened = redisDestination(target);

      closers.push(opened.close);

      return opened.destination;
    }
  }

  console.error(
    "Pass --sqlite <file>, --postgres <url>, --duckdb <file>, --clickhouse <url>, --redis <url>, --filesystem <dir> or --s3 <endpoint> --bucket <name>",
  );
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

  const [{ datatap, RunError }, { oauth2ClientCredentials, rest }, { ordersConnection }] =
    await Promise.all([import("datatap"), import("datatap/rest"), import("./graphql/resource.ts")]);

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
    const connection = ordersConnection(api, cursor.start);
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
      connection,
      notes,
    };
  };

  const mainResources = (api: string) => {
    const { customers, orders, search, connection, notes } = shopResources(api);
    const loaded = options.graphql ? connection : options.search ? search : orders;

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
        destination: await destination(),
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
    await Promise.all(closers.map((close) => close()));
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
  await Promise.all(closers.map((close) => close()));
};

const snapshot = async () => {
  if (options.filesystem !== undefined || options.s3 !== undefined) {
    const { filesystemTarget, snapshotFilesystem } = await import("./filesystem.ts");
    const target = filesystemTarget(options);

    if (target !== undefined) {
      return { destination: "filesystem" as const, snapshot: await snapshotFilesystem(target) };
    }
  }

  if (options.sqlite !== undefined) {
    const { snapshotSqlite } = await import("./snapshot.ts");

    return { destination: "sqlite" as const, snapshot: snapshotSqlite(options.sqlite) };
  }

  if (options.postgres !== undefined) {
    const { snapshotPostgres } = await import("./snapshot.ts");

    return {
      destination: "postgres" as const,
      snapshot: await snapshotPostgres(options.postgres, options.schema),
    };
  }

  if (options.duckdb !== undefined) {
    const { snapshotDuckdb } = await import("./snapshot.ts");

    return { destination: "duckdb" as const, snapshot: await snapshotDuckdb(options.duckdb) };
  }

  if (options.clickhouse !== undefined) {
    const [{ clickhouseTarget }, { snapshotClickhouse }] = await Promise.all([
      import("./clickhouse/target.ts"),
      import("./clickhouse/snapshot.ts"),
    ]);
    const target = clickhouseTarget(options);

    if (target !== undefined) {
      return { destination: "clickhouse" as const, snapshot: await snapshotClickhouse(target) };
    }
  }

  if (options.redis !== undefined) {
    const [{ redisTarget }, { snapshotRedis }] = await Promise.all([
      import("./redis/target.ts"),
      import("./redis/snapshot.ts"),
    ]);
    const target = redisTarget(options);

    if (target !== undefined) {
      return { destination: "redis" as const, snapshot: await snapshotRedis(target) };
    }
  }

  console.error(
    "Pass --sqlite <file>, --postgres <url>, --duckdb <file>, --clickhouse <url>, --redis <url>, --filesystem <dir> or --s3 <endpoint> --bucket <name>",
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
      "Usage: check <journey>/<step> --evidence DIR (--sqlite FILE | --postgres URL | --duckdb FILE | --clickhouse URL [--database NAME] | --redis URL [--key-prefix NAME] | --filesystem DIR | --s3 URL --bucket NAME)",
    );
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

  const { results, notes } = checkStep(step, {
    ...taken,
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
} else if (command === "runtime") {
  console.log(navigator.userAgent);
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
    "Usage: node verify/pipeline.ts serve|run|seed-source|dump|check|wait-blocked|drop-idle|hold-commits|hold-moves|create-database|create-bucket|runtime [options]",
  );
  process.exitCode = 2;
}
