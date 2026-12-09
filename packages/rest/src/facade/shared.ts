import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Effect, Exit, Layer, Option, Predicate, Ref, Schema, Semaphore } from "effect";

import { RestClient } from "../client.ts";
import { ResponseError } from "../errors.ts";
import { isJsonObject } from "../json.ts";
import type { JsonObject, RestRecord } from "../json.ts";
import { makeTokenCache } from "../token-cache.ts";
import type { RestOptions } from "../types.ts";

const JsonText = Schema.fromJsonString(Schema.Json);

export const jsonSnapshot = (value: unknown): JsonObject | undefined => {
  const encoded = Schema.encodeUnknownExit(JsonText)(value);
  const snapshot = Exit.isSuccess(encoded)
    ? Schema.decodeOption(JsonText)(encoded.value)
    : Option.none();

  return Option.isSome(snapshot) && isJsonObject(snapshot.value) ? snapshot.value : undefined;
};

const describeIssue = ({ message, path = [] }: StandardSchemaV1.Issue) => {
  const where = path
    .map((segment) => String(Predicate.isObject(segment) ? segment.key : segment))
    .join(".");

  return where === "" ? message : `${where}: ${message}`;
};

const validateRecords = (
  schema: StandardSchemaV1<unknown, object>,
  records: ReadonlyArray<JsonObject>,
) =>
  Promise.all(
    records.map(async (record) => ({
      record,
      result: await schema["~standard"].validate(record),
    })),
  );

export const validatorFor = (name: string, schema: StandardSchemaV1<unknown, object>) =>
  Effect.fnUntraced(function* (records: ReadonlyArray<JsonObject>, url: URL) {
    const mismatch = (detail: string, cause: unknown) =>
      new ResponseError({
        url: url.href,
        message: `Resource "${name}" got a record from ${url.href} that does not match its schema: ${detail}`,
        cause,
      });
    const checked = yield* Effect.tryPromise({
      try: () => validateRecords(schema, records),
      catch: (cause) => mismatch(cause instanceof Error ? cause.message : String(cause), cause),
    });
    const values: Array<RestRecord> = [];

    for (const { record, result } of checked) {
      if (result.issues !== undefined) {
        return yield* mismatch(result.issues.map(describeIssue).join("; "), {
          record,
          issues: result.issues,
        });
      }

      values.push(result.value);
    }

    return values;
  });

const limitedClient = (client: Layer.Layer<RestClient>, concurrency: number) => {
  const permits = Semaphore.makeUnsafe(concurrency);

  return Layer.effect(
    RestClient,
    Effect.gen(function* () {
      const inner = yield* RestClient;

      return { get: (request) => permits.withPermits(1)(inner.get(request)) };
    }),
  ).pipe(Layer.provide(client));
};

export const pagedClient = (options: RestOptions) =>
  limitedClient(
    RestClient.layer(options, Ref.makeUnsafe(0), makeTokenCache()),
    options.concurrency ?? 1,
  );
