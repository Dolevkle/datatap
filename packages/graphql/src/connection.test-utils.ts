import type { JsonObject, JsonValue } from "@datatap/rest";
import type { Page, PageRequest } from "@datatap/rest/internal";
import { Schema } from "effect";

export const ENDPOINT = "https://api.example.com/graphql";

export const QUERY = "query ($owner: String!, $after: String) { repository { id } }";

export const Word = Schema.String.check(Schema.isPattern(/^[a-z]{1,8}$/));

export const Cursor = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9=]{1,12}$/));

export const DataPath = Schema.Literals(["issues", "repository.issues", "viewer.org.repos.items"]);

export const Item = Schema.Struct({ id: Schema.Int, title: Word });

export type Item = typeof Item.Type;

export const Items = Schema.Array(Item).check(Schema.isMaxLength(6));

const Scalar = Schema.Union([Schema.String, Schema.Int, Schema.Boolean, Schema.Null]);

export const Variables = Schema.Array(Schema.Tuple([Word, Scalar])).check(Schema.isMaxLength(4));

export const variablesOf = (entries: typeof Variables.Type): JsonObject =>
  Object.fromEntries(entries);

export const dataAt = (dataPath: string, value: JsonValue | undefined): JsonValue => {
  const nested = dataPath
    .split(".")
    .reduceRight<JsonValue | undefined>(
      (inner, key) => (inner === undefined ? {} : { [key]: inner }),
      value,
    );

  return { data: nested ?? {} };
};

export const postOf = (query: string, variables: JsonObject): PageRequest => ({
  method: "POST",
  url: new URL(ENDPOINT),
  body: { query, variables },
});

export const pageOf = (request: PageRequest, body: JsonValue): Page => ({
  request,
  headers: new Headers(),
  body,
  recordCount: 0,
});
