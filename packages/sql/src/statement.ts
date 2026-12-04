export type SqlValue = string | number | bigint | boolean | null;

export interface SqlStatement {
  readonly sql: string;
  readonly values: ReadonlyArray<SqlValue>;
}

export const plain = (sql: string): SqlStatement => ({ sql, values: [] });
