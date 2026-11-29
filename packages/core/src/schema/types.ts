import type { Column, PipelineState, Table } from "../state.ts";

export type ColumnType = typeof Column.Type.type;

export type ColumnSchema = typeof Column.Type;

export type TableSchema = typeof Table.Type;

export type DataRecord = ReadonlyMap<string, unknown>;

export type StoredState = typeof PipelineState.Type;
