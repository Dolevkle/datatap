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

const counted = <const Statuses extends ReadonlyArray<string>>(statuses: Statuses) =>
  Schema.Struct({
    status: Schema.Literals(statuses),
    resource: Schema.String,
    table: Schema.String,
    rowCount: Schema.Int,
    deletedCount: Schema.Int,
    schemaChanges: Schema.Array(SchemaChange),
  });

export const LoadedResource = counted(["loaded"]);

export type LoadedResource = typeof LoadedResource.Type;

const PartialResource = counted(["partial"]);

export type ResourceResult =
  | LoadedResource
  | typeof PartialResource.Type
  | typeof SkippedResource.Type;

const SkippedResource = counted(["skipped"]);

export const ResourceOutcome = Schema.Union([
  LoadedResource,
  PartialResource,
  Schema.Struct({
    status: Schema.Literals(["failed", "skipped"]),
    resource: Schema.String,
    table: Schema.String,
  }),
]);

export type ResourceOutcome = typeof ResourceOutcome.Type;
