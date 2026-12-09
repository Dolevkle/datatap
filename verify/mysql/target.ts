import { createConnection } from "mysql2/promise";
import type { Connection, RowDataPacket } from "mysql2/promise";

export interface MysqlTarget {
  readonly url: string;
  readonly database: string;
}

interface TargetOptions {
  readonly mysql?: string | undefined;
  readonly database: string;
}

export type Cell = string | number | bigint | boolean | null;

export const mysqlTarget = (options: TargetOptions): MysqlTarget | undefined =>
  options.mysql === undefined ? undefined : { url: options.mysql, database: options.database };

export const quoted = (name: string) => `\`${name.replaceAll("`", "``")}\``;

const cellOf = (value: unknown): Cell =>
  value === null ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "bigint" ||
  typeof value === "boolean"
    ? value
    : JSON.stringify(value);

export const select = async (
  connection: Connection,
  sql: string,
  parameters: ReadonlyArray<string> = [],
): Promise<ReadonlyArray<Readonly<Record<string, Cell>>>> => {
  const [rows] = await connection.query<Array<RowDataPacket>>(sql, [...parameters]);

  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([name, value]: [string, unknown]) => [name, cellOf(value)]),
    ),
  );
};

export const withConnection = async <Result>(
  url: string,
  work: (connection: Connection) => Promise<Result>,
) => {
  const connection = await createConnection({ uri: url });

  try {
    return await work(connection);
  } finally {
    await connection.end();
  }
};
