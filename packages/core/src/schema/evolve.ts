import { Effect } from "effect";

import type { Row, SchemaChange } from "../destination.ts";
import { DataError } from "../errors.ts";
import type { Resource } from "../resource.ts";
import { flattenFields } from "./fields.ts";
import type { FieldValue } from "./fields.ts";
import { LOAD_ID_COLUMN, normalizeIdentifier, variantIdentifier } from "./naming.ts";
import type { ColumnSchema, ColumnType, DataRecord, TableSchema } from "./types.ts";

export interface Evolution {
  readonly table: TableSchema;
  readonly changes: ReadonlyArray<SchemaChange>;
  readonly rows: ReadonlyArray<Row>;
}

const LOAD_ID: ColumnSchema = { name: LOAD_ID_COLUMN, type: "text", primaryKey: false };

const fits = (value: ColumnType, column: ColumnType) =>
  value === column ||
  (value === "bigint" && column === "double") ||
  (value === "timestamp" && column === "text");

const describeChanges = (
  current: TableSchema | undefined,
  table: TableSchema,
  added: ReadonlyArray<ColumnSchema>,
): ReadonlyArray<SchemaChange> => {
  if (current === undefined) {
    return [{ kind: "create-table", table }];
  }

  return added.length > 0 ? [{ kind: "add-columns", table, columns: added }] : [];
};

export const evolveTable = Effect.fnUntraced(function* (
  current: TableSchema | undefined,
  resource: Resource,
  records: ReadonlyArray<DataRecord>,
  loadId: string,
): Effect.fn.Return<Evolution, DataError> {
  const fail = (message: string) => new DataError({ resource: resource.name, message });
  const keyColumns = new Set(resource.primaryKey.map(normalizeIdentifier));
  const switchesMerge =
    current !== undefined &&
    (current.writeDisposition === "merge") !== (resource.writeDisposition === "merge");

  if (switchesMerge) {
    return yield* fail(
      `Table "${resource.tableName}" was created for "${current.writeDisposition}" and cannot switch to "${resource.writeDisposition}". Drop the table to change to or from "merge".`,
    );
  }

  const columns = new Map((current?.columns ?? [LOAD_ID]).map((column) => [column.name, column]));
  const added: Array<ColumnSchema> = [];
  const rows: Array<Row> = [];

  const ensureColumn = (name: string, type: ColumnType) => {
    if (!columns.has(name)) {
      const column = { name, type, primaryKey: keyColumns.has(name) };

      columns.set(name, column);
      added.push(column);
    }
  };

  for (const record of records) {
    const row = new Map<string, FieldValue>([[LOAD_ID_COLUMN, loadId]]);

    for (const [name, field] of flattenFields(record)) {
      if (field.kind === "unsupported") {
        return yield* fail(`Field "${name}" holds ${field.description}.`);
      }

      if (field.kind === "value") {
        const existing = columns.get(name);

        if (existing === undefined || fits(field.type, existing.type)) {
          ensureColumn(name, field.type);
          row.set(name, field.value);
        } else if (existing.primaryKey) {
          return yield* fail(
            `Primary key column "${name}" holds ${existing.type} values, but a record has a ${field.type} value.`,
          );
        } else {
          const variant = variantIdentifier(name, field.type);

          ensureColumn(variant, field.type);
          row.set(variant, field.value);
        }
      }
    }

    for (const key of keyColumns) {
      if (!row.has(key)) {
        return yield* fail(`A record is missing its primary key field "${key}".`);
      }
    }

    rows.push(Object.fromEntries(row));
  }

  const table: TableSchema = {
    name: resource.tableName,
    writeDisposition: resource.writeDisposition,
    columns: [...columns.values()],
  };

  return { table, changes: describeChanges(current, table, added), rows };
});
