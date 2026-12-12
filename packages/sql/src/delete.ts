import type { Row, TableSchema } from "@datatap/core";

import type { SqlDialect } from "./dialect.ts";
import type { SqlStatement } from "./statement.ts";

export const deleteRows = (
  dialect: SqlDialect,
  table: TableSchema,
  keys: ReadonlyArray<Row>,
): ReadonlyArray<SqlStatement> => {
  const columns = table.columns.filter((column) => column.primaryKey);
  const width = columns.length;
  const size = Math.max(1, Math.floor(dialect.maxParameters / width));
  const names = columns.map(({ name }) => dialect.identifier(name));

  return Array.from({ length: Math.ceil(keys.length / size) }, (_, index) => {
    const batch = keys.slice(index * size, (index + 1) * size);
    const tuples = batch.map((_key, keyIndex) => {
      const placeholders = columns.map((_column, column) =>
        dialect.placeholder(keyIndex * width + column + 1),
      );

      return width === 1 ? placeholders.join("") : `(${placeholders.join(", ")})`;
    });
    const match = `${width === 1 ? names.join("") : `(${names.join(", ")})`} IN (${tuples.join(", ")})`;

    return {
      sql: `DELETE FROM ${dialect.table(table.name)} WHERE ${match}`,
      values: batch.flatMap((key) =>
        columns.map(({ name, type }) => dialect.value(type, key[name])),
      ),
    };
  });
};
