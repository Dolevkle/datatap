import type { Column, CursorState, Table, TableState } from "../state.ts";

export type ColumnType = typeof Column.Type.type;

export type ColumnSchema = typeof Column.Type;

export type TableSchema = typeof Table.Type;

export type DataRecord = object;

export type StoredState = typeof TableState.Type;

export type StoredCursor = typeof CursorState.Type;
