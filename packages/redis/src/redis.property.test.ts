import type { Row } from "@datatap/core";
import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { describeDestinationContract } from "@datatap/testing";
import { AdversarialText, Int64, toInt64 } from "@datatap/testing/generators";
import { Effect, Schema } from "effect";

import type { RedisClient } from "./client.ts";
import { entry } from "./entry.ts";
import { redis } from "./redis.ts";
import { freshPrefix, sharedClient } from "./redis.test-utils.ts";
import { decodeRow } from "./values.ts";

const StoredState = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.optional(
      Schema.Struct({
        columns: Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })),
      }),
    ),
  }),
);

const decodeStored = Schema.decodeUnknownSync(StoredState);

const decodeTexts = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const decodeText = Schema.decodeUnknownSync(Schema.String);

const readRows = async (
  client: RedisClient,
  keyPrefix: string,
  table: string,
): Promise<ReadonlyArray<Row>> => {
  const state = await client.sendCommand(["HGET", `${keyPrefix}:_datatap:state:${table}`, "state"]);
  const columns = typeof state === "string" ? (decodeStored(state).schema?.columns ?? []) : [];
  const types = new Map(columns.map(({ name, type }) => [name, type]));
  const keys = decodeTexts(
    await client.sendCommand(["ZRANGE", `${keyPrefix}:_datatap:keys:${table}`, "0", "-1"]),
  );

  return Promise.all(
    keys.map(async (key): Promise<Row> => {
      const stored = decodeRow(decodeText(await client.sendCommand(["GET", key])));

      return Object.fromEntries(
        Object.entries(stored).map(([name, value]): [string, Row[string]] => {
          if (types.get(name) === "bigint" && typeof value === "string") {
            return [name, BigInt(value)];
          }

          return [
            name,
            typeof value === "object" && value !== null ? JSON.stringify(value) : value,
          ];
        }),
      );
    }),
  );
};

const client = sharedClient();

const byId = (table: string) => entry({ key: (row) => [table, row["id"]] });

describeDestinationContract({
  name: "redis",
  supportsMerge: true,
  supportsDelete: true,
  rowIdentity: "key",
  runs: { differential: 12, text: 12, int64: 8, timestamp: 12 },
  create: async () => {
    const keyPrefix = freshPrefix("contract");

    return {
      destination: redis({
        client,
        keyPrefix,
        entries: {
          notes: byId("notes"),
          marker: byId("marker"),
          events: byId("events"),
          items: byId("items"),
        },
      }),
      readRows: (table) => readRows(client, keyPrefix, table),
      readStateTables: async () =>
        decodeTexts(await client.sendCommand(["KEYS", `${keyPrefix}:_datatap:state:*`])).map(
          (key) => key.slice(`${keyPrefix}:_datatap:state:`.length),
        ),
    };
  },
});

const Thing = Schema.Struct({
  id: Int64,
  text: AdversarialText,
  flag: Schema.Boolean,
  ratio: Schema.Finite,
  tags: Schema.Array(AdversarialText),
});

const Things = Schema.Array(Thing).check(Schema.isMinLength(1), Schema.isMaxLength(5));

const cachedInt = (value: bigint) =>
  Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();

const fractionOf = (value: number) => Math.atan(value) / (2 * Math.PI) + 0.5;

const things = entry({ key: (row) => ["thing", row["id"]] });

describe("a row read back with the entry that wrote it", () => {
  it.effect.prop(
    "holds each column of the table as JSON, with a 64-bit integer past 2^53 as its decimal text and a timestamp in UTC with six fraction digits",
    [Things],
    ([generated]) =>
      Effect.promise(async () => {
        const cache = redis({ client, keyPrefix: freshPrefix("get"), entries: { things } });
        const items = generated.map(({ id, text, flag, ratio, tags }) => ({
          id: toInt64(id),
          text,
          flag,
          ratio: fractionOf(ratio),
          tags: [...tags],
          at: "2026-03-01T10:15:30.5+02:00",
        }));
        const loaded = await datatap({ destination: cache }).run(
          resource("things", { write: "merge", primaryKey: "id", load: () => items }),
        );
        const last = [...new Map(items.map((item) => [item.id, item])).values()];
        const read = await Promise.all(last.map(({ id }) => cache.get(things, { id })));

        expect(read).toStrictEqual(
          last.map(({ id, text, flag, ratio, tags }) => ({
            id: cachedInt(id),
            text,
            flag,
            ratio,
            tags,
            at: "2026-03-01T08:15:30.500000Z",
            _datatap_load_id: loaded.loadId,
          })),
        );
      }),
    { arbitrary: { runs: 20 } },
  );
});
