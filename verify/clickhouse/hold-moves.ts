import { createServer, request } from "node:http";
import type { IncomingMessage } from "node:http";

interface Target {
  readonly clickhouse?: string | undefined;
  readonly table: string;
  readonly skip: string;
}

const bodyOf = async (incoming: IncomingMessage) => {
  const chunks: Array<Uint8Array> = [];

  for await (const chunk of incoming) {
    chunks.push(Buffer.from(chunk));
  }

  return Buffer.concat(chunks);
};

export const holdMoves = async ({ clickhouse, table, skip }: Target) => {
  if (clickhouse === undefined) {
    console.error("Pass --clickhouse <url> [--table orders] [--skip K]");
    process.exitCode = 2;
    return;
  }

  const upstream = new URL(clickhouse);
  const letThrough = Number(skip);
  const quoted = `\`${table}\``;
  const lands = (statement: string) =>
    statement.endsWith(`TO TABLE ${quoted}`) ||
    statement.startsWith(`ALTER TABLE ${quoted} REPLACE PARTITION`);
  let seen = 0;

  const server = createServer((incoming, outgoing) => {
    void (async () => {
      const body = await bodyOf(incoming);
      const statement = `${new URL(incoming.url ?? "/", upstream).searchParams.get("query") ?? ""}${body.toString("utf8")}`;

      if (lands(statement.trim())) {
        seen += 1;

        if (seen > letThrough) {
          console.log(`holding moves: ${statement.trim()}`);
          return;
        }
      }

      const forwarded = request(
        {
          hostname: upstream.hostname,
          port: upstream.port,
          method: incoming.method,
          path: incoming.url,
          headers: { ...incoming.headers, host: upstream.host },
        },
        (answer) => {
          outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(outgoing);
        },
      );

      forwarded.on("error", () => {
        outgoing.destroy();
      });
      forwarded.end(body);
    })();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = new URL(clickhouse);

  url.port = String(port);
  console.log(`listening ${url.toString()}`);

  await new Promise<void>((resolve) => {
    process.once("SIGTERM", () => {
      server.closeAllConnections();
      server.close();
      resolve();
    });
  });
  console.log(`released moves after ${seen} matching statements`);
};
