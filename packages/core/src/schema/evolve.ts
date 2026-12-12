import { Effect } from "effect";

import type { Row, SchemaChange } from "../destination.ts";
import { DataError } from "../errors.ts";
import type { Resource } from "../resource.ts";
import { flattenFields } from "./fields.ts";
import type { FieldValue } from "./fields.ts";
import { memoizedNormalizer, normalizeIdentifier, variantIdentifier } from "./naming.ts";
import { LOAD_ID_COLUMN, RESERVED_COLUMNS } from "./reserved.ts";
import type { ColumnSchema, ColumnType, DataRecord, TableSchema } from "./types.ts";

export interface Evolution {
  readonly table: TableSchema;
  readonly changes: ReadonlyArray<SchemaChange>;
  readonly rows: ReadonlyArray<Row>;
}

interface RowDraft {
  [column: string]: FieldValue;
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
    (current.writeDisposition === "merge") !== (resource.write === "merge");

  if (switchesMerge) {
    return yield* fail(
      `Table "${resource.table}" was created for "${current.writeDisposition}" and cannot switch to "${resource.write}". Drop the table to change to or from "merge".`,
    );
  }

  const storedKey = (current?.columns ?? [])
    .filter((column) => column.primaryKey)
    .map(({ name }) => name);
  const changesKey =
    current?.writeDisposition === "merge" &&
    (storedKey.length !== keyColumns.size || storedKey.some((name) => !keyColumns.has(name)));

  if (changesKey) {
    return yield* fail(
      `Table "${resource.table}" merges by primary key (${storedKey.join(", ")}) and cannot change to (${[...keyColumns].join(", ")}). Drop the table to change the primary key of a "merge" table.`,
    );
  }

  const normalize = memoizedNormalizer();
  const columns = new Map((current?.columns ?? [LOAD_ID]).map((column) => [column.name, column]));
  const added: Array<ColumnSchema> = [];
  const rows: Array<Row> = [];
  const sources = new Map<string, string>();

  const ensureColumn = (name: string, type: ColumnType) => {
    if (!columns.has(name)) {
      const column = { name, type, primaryKey: keyColumns.has(name) };

      columns.set(name, column);
      added.push(column);
    }
  };

  for (const record of records) {
    const row: RowDraft = { [LOAD_ID_COLUMN]: loadId };

    sources.clear();

    for (const { column: name, source, field } of flattenFields(
      Object.entries(record),
      normalize,
    )) {
      const claimant = sources.get(name);

      if (RESERVED_COLUMNS.has(name)) {
        return yield* fail(
          `Field "${source}" maps to column "${name}", which datatap reserves for its own use. Rename it in the resource's load function.`,
        );
      }

      if (claimant !== undefined) {
        return yield* fail(
          `Fields "${claimant}" and "${source}" both map to column "${name}". Rename one of them in the resource's load function.`,
        );
      }

      sources.set(name, source);

      if (field.kind === "unsupported") {
        return yield* fail(`Field "${name}" holds ${field.description}.`);
      }

      if (field.kind === "value") {
        const existing = columns.get(name);

        if (existing === undefined || fits(field.type, existing.type)) {
          ensureColumn(name, field.type);
          row[name] = field.value;
        } else if (existing.primaryKey) {
          return yield* fail(
            `Primary key column "${name}" holds ${existing.type} values, but a record has a ${field.type} value.`,
          );
        } else {
          const variant = variantIdentifier(name, field.type);

          ensureColumn(variant, field.type);
          row[variant] = field.value;
        }
      }
    }

    for (const key of keyColumns) {
      if (!Object.hasOwn(row, key)) {
        return yield* fail(`A record is missing its primary key field "${key}".`);
      }
    }

    rows.push(row);
  }

  const table: TableSchema = {
    name: resource.table,
    writeDisposition: resource.write,
    columns: [...columns.values()],
  };

  return { table, changes: describeChanges(current, table, added), rows };
});
