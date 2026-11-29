import { Schema } from "effect";

import { Column, Table } from "./state.ts";

export const SchemaChange = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("create-table"), table: Table }),
  Schema.Struct({
    kind: Schema.Literal("add-columns"),
    table: Table,
    columns: Schema.Array(Column),
  }),
]);

export const LoadedResource = Schema.Struct({
  status: Schema.Literal("loaded"),
  resource: Schema.String,
  table: Schema.String,
  rowCount: Schema.Int,
  schemaChanges: Schema.Array(SchemaChange),
});

export type LoadedResource = typeof LoadedResource.Type;

export const ResourceOutcome = Schema.Union([
  LoadedResource,
  Schema.Struct({
    status: Schema.Literals(["failed", "skipped"]),
    resource: Schema.String,
    table: Schema.String,
  }),
]);

export type ResourceOutcome = typeof ResourceOutcome.Type;
