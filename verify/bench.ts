import { datatap, memory, resource } from "datatap";
import type { Destination, Resource } from "datatap";
import { postgres } from "datatap/postgres";
import { rest } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    records: { type: "string", default: "100000" },
    destination: { type: "string", default: "memory" },
    write: { type: "string", default: "append" },
    cursor: { type: "boolean", default: false },
    postgres: { type: "string" },
    issues: { type: "string", default: "500" },
    comments: { type: "string", default: "3" },
    latency: { type: "string", default: "20" },
    concurrency: { type: "string", default: "1" },
    repeat: { type: "string", default: "3" },
  },
});

const START = Date.parse("2026-01-01T00:00:00Z");

const issue = (id: number) => ({
  id,
  node_id: `I_${id.toString(36)}`,
  number: id,
  title: `Issue number ${id} about something`,
  state: id % 3 === 0 ? "closed" : "open",
  locked: false,
  comments: 3,
  author_association: "MEMBER",
  body: "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(4),
  user: { login: `user${id % 50}`, id: id % 50, type: "User", site_admin: false },
  labels: [{ id: 1, name: "bug", color: "d73a4a" }],
  reactions: { total_count: id % 4, plus_one: id % 2, heart: 0, rocket: 0 },
  created_at: new Date(START + id * 1000).toISOString(),
  updated_at: new Date(START + id * 60_000).toISOString(),
  closed_at: null,
});

const comment = (issueNumber: number, position: number) => ({
  id: issueNumber * 1000 + position,
  body: `Comment ${position} on ${issueNumber}`,
  user: { login: `user${position}`, id: position },
  created_at: new Date(START + issueNumber * 60_000 + position).toISOString(),
  updated_at: new Date(START + issueNumber * 60_000 + position).toISOString(),
});

const integer = (value: string) => Number.parseInt(value, 10);

const destinationOf = (name: string, schema: string): Destination => {
  if (name === "memory") {
    return memory();
  }

  if (name === "sqlite") {
    return sqlite({ path: ":memory:" });
  }

  if (options.postgres === undefined) {
    throw new Error("Pass --postgres URL");
  }

  return postgres({ connectionString: options.postgres, schema });
};

const time = async (label: string, work: () => Promise<number>) => {
  const started = performance.now();
  const rows = await work();
  const elapsed = performance.now() - started;

  console.log(
    `${label}: ${elapsed.toFixed(0)} ms, ${rows} rows, ${((rows / elapsed) * 1000).toFixed(0)} rows/s`,
  );

  return elapsed;
};

const runOnce = async (destination: Destination, resources: ReadonlyArray<Resource>) => {
  const result = await datatap({ destination }).run(resources);

  return result.resources.reduce((total, load) => total + load.rowCount, 0);
};

const engineBench = async () => {
  const records = integer(options.records);
  const write = options.write === "merge" ? "merge" : "append";
  const cursor = options.cursor ? ({ field: "updated_at" } as const) : undefined;
  function* load() {
    for (let page = 0; page < records / 100; page += 1) {
      yield Array.from({ length: 100 }, (_, index) => issue(page * 100 + index + 1));
    }
  }
  const issues =
    write === "merge"
      ? resource("issues", { write, primaryKey: "id", cursor, load })
      : resource("issues", { cursor, load });

  for (let attempt = 0; attempt < integer(options.repeat); attempt += 1) {
    const destination = destinationOf(
      options.destination,
      `bench_${Date.now().toString(36)}_${attempt}`,
    );

    await time(`engine ${options.destination} ${write}${options.cursor ? " cursor" : ""}`, () =>
      runOnce(destination, [issues]),
    );
  }
};

const restBench = async () => {
  const total = integer(options.issues);
  const perIssue = integer(options.comments);
  const latency = integer(options.latency);
  const all = Array.from({ length: total }, (_, index) => issue(index + 1));
  let requests = 0;

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const comments = /^\/issues\/(\d+)\/comments$/.exec(url.pathname)?.[1];
    const page = Number(url.searchParams.get("page") ?? "1");
    const respond = (body: unknown, next: boolean) => {
      const link = new URL(url);

      link.host = request.headers.host ?? link.host;
      link.searchParams.set("page", String(page + 1));
      response.setHeader("content-type", "application/json");

      if (next) {
        response.setHeader("link", `<${link.href}>; rel="next"`);
      }

      response.writeHead(200);
      response.end(JSON.stringify(body));
    };

    requests += 1;
    setTimeout(() => {
      if (comments !== undefined) {
        respond(
          Array.from({ length: perIssue }, (_, index) => comment(Number(comments), index + 1)),
          false,
        );
      } else {
        respond(all.slice((page - 1) * 100, page * 100), page * 100 < total);
      }
    }, latency);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const github = rest({
    baseUrl: `http://127.0.0.1:${port}`,
    paginate: "link-header",
    concurrency: integer(options.concurrency),
  });
  const issues = github.resource("issues", {
    write: "merge",
    primaryKey: "id",
    cursor: { field: "updated_at", param: "since", start: "2026-01-01" },
  });
  const comments = github.resource("comments", {
    path: "issues/{number}/comments",
    parent: issues,
    include: ["id"],
    write: "merge",
    primaryKey: "id",
  });

  for (let attempt = 0; attempt < integer(options.repeat); attempt += 1) {
    requests = 0;
    await time(
      `rest ${options.destination} ${total} issues, ${latency} ms latency, concurrency ${options.concurrency}`,
      () =>
        runOnce(destinationOf(options.destination, `bench_rest_${attempt}`), [issues, comments]),
    );
    console.log(`  requests: ${requests}`);
  }

  server.close();
};

if (positionals[0] === "engine") {
  await engineBench();
} else if (positionals[0] === "rest") {
  await restBench();
} else {
  console.error("Usage: node verify/bench.ts engine|rest [options]");
  process.exitCode = 2;
}
