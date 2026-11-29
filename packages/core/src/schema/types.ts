import type { Column, PipelineState, Table } from "../state.ts";

/** A column type. Destinations map each one to a native type. */
export type ColumnType = typeof Column.Type.type;

/** A column in a destination table. */
export type ColumnSchema = typeof Column.Type;

/** A destination table, with its columns in creation order. */
export type TableSchema = typeof Table.Type;

export type DataRecord = ReadonlyMap<string, unknown>;

export type StoredState = typeof PipelineState.Type;
