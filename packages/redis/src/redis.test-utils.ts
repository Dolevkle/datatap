import { Predicate, Schema } from "effect";
import { createClient } from "redis";
import { afterAll, beforeAll, inject } from "vite-plus/test";

import type { RedisClient, RedisReply } from "./client.ts";
import { TOMBSTONE } from "./scripts.ts";
import { decodeRow } from "./values.ts";
import type { CachedRow } from "./values.ts";

export const serverUrl = inject("redisUrl");

export const messageOf = (error: unknown) => (Predicate.isError(error) ? error.message : undefined);

export const freshPrefix = (label: string) => `${label}-${crypto.randomUUID()}`;

export const openClient = (url: string = serverUrl) => {
  const client = createClient({ url, socket: { reconnectStrategy: false } });

  client.on("error", () => {});

  return client;
};

export const sharedClient = (): RedisClient => {
  const client = openClient();

  beforeAll(async () => {
    await client.connect();
  });

  afterAll(async () => {
    await client.close();
  });

  return client;
};

const decodeTexts = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const decodeNumber = Schema.decodeUnknownSync(Schema.Finite);

const decodeText = Schema.decodeUnknownSync(Schema.String);

interface TableSnapshot {
  readonly version: number;
  readonly state: string | null;
  readonly keys: ReadonlyArray<string>;
}

export interface Snapshot {
  readonly rows: Readonly<Record<string, CachedRow>>;
  readonly expiring: ReadonlyArray<string>;
  readonly tables: Readonly<Record<string, TableSnapshot>>;
  readonly staged: ReadonlyArray<Readonly<Record<string, CachedRow | null>>>;
}

const STATE = "_datatap:state:";

const INDEX = "_datatap:keys:";

const STAGE = "_datatap:stage:";

export const snapshot = async (client: RedisClient, keyPrefix: string): Promise<Snapshot> => {
  const lead = `${keyPrefix}:`;
  const local = (key: string) => key.slice(lead.length);
  const texts = async (...args: Array<string>) => decodeTexts(await client.sendCommand(args));
  const names = (await texts("KEYS", `${lead}*`)).map(local).toSorted();
  const internal = (kind: string) =>
    names.filter((name) => name.startsWith(kind)).map((name) => name.slice(kind.length));
  const rowNames = names.filter((name) => !name.startsWith("_datatap:"));
  const tableNames = [...new Set([...internal(STATE), ...internal(INDEX)])];
  const rows = await Promise.all(
    rowNames.map(async (name) => {
      const value = decodeRow(decodeText(await client.sendCommand(["GET", `${lead}${name}`])));
      const expires = decodeNumber(await client.sendCommand(["PTTL", `${lead}${name}`])) > 0;

      return { name, value, expires };
    }),
  );
  const hash = async (key: string) => {
    const fields = await texts("HKEYS", key);
    const values = fields.length === 0 ? [] : await texts("HMGET", key, ...fields);

    return fields.map((field, index) => [field, values[index] ?? ""] as const);
  };
  const tables = await Promise.all(
    tableNames.map(async (table) => {
      const stored = new Map(await hash(`${lead}${STATE}${table}`));
      const keys = (await texts("ZRANGE", `${lead}${INDEX}${table}`, "0", "-1")).map(local);

      return [
        table,
        {
          version: Number(stored.get("version") ?? 0),
          state: stored.get("state") ?? null,
          keys: keys.toSorted(),
        },
      ] as const;
    }),
  );
  const staged = await Promise.all(
    internal(STAGE).map(async (transaction) =>
      Object.fromEntries(
        (await hash(`${lead}${STAGE}${transaction}`)).map(([key, value]) => [
          local(key),
          value === TOMBSTONE ? null : decodeRow(value),
        ]),
      ),
    ),
  );

  return {
    rows: Object.fromEntries(rows.map(({ name, value }) => [name, value])),
    expiring: rows.filter(({ expires }) => expires).map(({ name }) => name),
    tables: Object.fromEntries(tables),
    staged: staged.toSorted((left, right) =>
      JSON.stringify(left) < JSON.stringify(right) ? -1 : 1,
    ),
  };
};

type Send = () => Promise<RedisReply>;

export type Around = (args: ReadonlyArray<string>, run: Send) => Promise<RedisReply>;

export const intercepting = (client: RedisClient, around: Around): RedisClient => ({
  sendCommand: (args) => around(args, () => client.sendCommand(args)),
});
