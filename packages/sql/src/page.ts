import { Predicate } from "effect";

import type { SqlDialect } from "./dialect.ts";
import type { Bound, KeyValue, ReadPlan } from "./plan.ts";
import type { SourceRow } from "./reader.ts";
import type { SqlStatement, SqlValue } from "./statement.ts";

type ReadDialect = Pick<SqlDialect, "table" | "identifier" | "placeholder">;

const afterClause = (dialect: ReadDialect, plan: ReadPlan, key: ReadonlyArray<KeyValue>) => {
  const values: Array<SqlValue> = [];
  const place = (value: KeyValue) => {
    values.push(value);

    return dialect.placeholder(values.length);
  };
  const pairs = plan.orderKey.flatMap((column, index) => {
    const value = key[index];

    return value === undefined ? [] : [{ column: dialect.identifier(column), value }];
  });
  const disjuncts = pairs.map(({ column, value }, last) => {
    const equal = pairs.slice(0, last).map((before) => `${before.column} = ${place(before.value)}`);

    return `(${[...equal, `${column} > ${place(value)}`].join(" AND ")})`;
  });

  return disjuncts.length === 0 ? undefined : { sql: disjuncts.join(" OR "), values };
};

const boundClause = (dialect: ReadDialect, plan: ReadPlan, bound: Bound) => {
  if (bound.kind === "after") {
    return afterClause(dialect, plan, bound.key);
  }

  if (bound.kind === "from" && plan.cursorField !== undefined) {
    return {
      sql: `${dialect.identifier(plan.cursorField)} >= ${dialect.placeholder(1)}`,
      values: [bound.value],
    };
  }

  return undefined;
};

export const pageStatement = (dialect: ReadDialect, plan: ReadPlan, bound: Bound): SqlStatement => {
  const clause = boundClause(dialect, plan, bound);
  const order = plan.orderKey.map((column, index) =>
    index === 0 && column === plan.cursorField
      ? `${dialect.identifier(column)} NULLS FIRST`
      : dialect.identifier(column),
  );
  const parts = [
    `SELECT * FROM ${dialect.table(plan.table)}`,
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
