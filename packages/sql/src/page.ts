import { Predicate } from "effect";

import type { SqlDialect } from "./dialect.ts";
import type { Bound, KeyValue, ReadPlan } from "./plan.ts";
import type { KeyPlaceholder, SourceRow, TableReading } from "./reader.ts";
import type { SqlStatement, SqlValue } from "./statement.ts";

type ReadDialect = Pick<SqlDialect, "table" | "identifier" | "placeholder" | "nullsFirst">;

const WHOLE_ROW: TableReading = {
  columns: "*",
  keyPlaceholder: (_column, placeholder) => placeholder,
};

const afterClause = (
  dialect: ReadDialect,
  plan: ReadPlan,
  key: ReadonlyArray<KeyValue>,
  keyPlaceholder: KeyPlaceholder,
) => {
  const values: Array<SqlValue> = [];
  const place = ({ name, value }: { readonly name: string; readonly value: KeyValue }) => {
    values.push(value);

    return keyPlaceholder(name, dialect.placeholder(values.length));
  };
  const pairs = plan.orderKey.flatMap((name, index) => {
    const value = key[index];

    return value === undefined ? [] : [{ name, column: dialect.identifier(name), value }];
  });
  const disjuncts = pairs.map((pair, last) => {
    const equal = pairs.slice(0, last).map((before) => `${before.column} = ${place(before)}`);

    return `(${[...equal, `${pair.column} > ${place(pair)}`].join(" AND ")})`;
  });

  return disjuncts.length === 0 ? undefined : { sql: disjuncts.join(" OR "), values };
};

const boundClause = (
  dialect: ReadDialect,
  plan: ReadPlan,
  bound: Bound,
  keyPlaceholder: KeyPlaceholder,
) => {
  if (bound.kind === "after") {
    return afterClause(dialect, plan, bound.key, keyPlaceholder);
  }

  if (bound.kind === "from" && plan.cursorField !== undefined) {
    return {
      sql: `${dialect.identifier(plan.cursorField)} >= ${keyPlaceholder(plan.cursorField, dialect.placeholder(1))}`,
      values: [bound.value],
    };
  }

  return undefined;
};

export const pageStatement = (
  dialect: ReadDialect,
  plan: ReadPlan,
  bound: Bound,
  reading: TableReading = WHOLE_ROW,
): SqlStatement => {
  const clause = boundClause(dialect, plan, bound, reading.keyPlaceholder);
  const order = plan.orderKey.map((column, index) =>
    index === 0 && column === plan.cursorField
      ? dialect.nullsFirst(dialect.identifier(column))
      : dialect.identifier(column),
  );
  const parts = [
    `SELECT ${reading.columns} FROM ${dialect.table(plan.table)}`,
    ...(clause === undefined ? [] : [`WHERE ${clause.sql}`]),
    ...(order.length === 0 ? [] : [`ORDER BY ${order.join(", ")}`]),
    ...(plan.paged ? [`LIMIT ${plan.pageSize}`] : []),
  ];

  return { sql: parts.join(" "), values: clause?.values ?? [] };
};

const isKeyValue = (value: unknown): value is KeyValue =>
  Predicate.isString(value) ||
  Predicate.isBigInt(value) ||
  Predicate.isBoolean(value) ||
  (Predicate.isNumber(value) && Number.isFinite(value));

export type KeyOf =
  | { readonly kind: "key"; readonly key: ReadonlyArray<KeyValue> }
  | { readonly kind: "invalid"; readonly column: string };

export const keyOf = (plan: ReadPlan, row: SourceRow): KeyOf => {
  const key: Array<KeyValue> = [];

  for (const column of plan.orderKey) {
    const value = row[column];

    if (!isKeyValue(value)) {
      return { kind: "invalid", column };
    }

    key.push(value);
  }

  return { kind: "key", key };
};
