import { setTimeout as delay } from "node:timers/promises";

import { mysqlTarget, select, withConnection } from "./target.ts";
import type { MysqlTarget } from "./target.ts";

interface AdminOptions {
  readonly mysql?: string | undefined;
  readonly database: string;
}

const targetOf = (options: AdminOptions) => {
  const target = mysqlTarget(options);

  if (target === undefined) {
    console.error("Pass --mysql <url> --database <name>");
    process.exit(2);
  }

  return target;
};

const waiters = ({ url, database }: MysqlTarget) =>
  withConnection(url, async (connection) => {
    const [row] = await select(
      connection,
      "SELECT count(*) AS waiting FROM performance_schema.processlist WHERE (state = 'User lock' OR state LIKE 'Waiting for % lock') AND info LIKE ?",
      [`%${database}%`],
    );

    return Number(row?.["waiting"]);
  });

export const waitBlocked = async (options: AdminOptions) => {
  const target = targetOf(options);
  const deadline = Date.now() + 30_000;

  while (Date.now() < deadline) {
    if ((await waiters(target)) > 0) {
      console.log("blocked: a session is waiting on a lock");
      return;
    }

    await delay(100);
  }

  console.error("no session waited on a lock within 30s");
  process.exitCode = 1;
};

export const dropIdleTransactions = async (options: AdminOptions) => {
  const { url, database } = targetOf(options);

  await withConnection(url, async (connection) => {
    const [row] = await select(
      connection,
      "SELECT IS_USED_LOCK(SHA2(CONCAT_WS('/', 'datatap-table', ?, 'orders'), 256)) AS holder",
      [database],
    );
    const holder = row?.["holder"] ?? null;

    if (holder !== null) {
      await connection.query(`KILL CONNECTION ${Number(holder)}`);
    }

    const dropped = holder === null ? 0 : 1;

    console.log(`dropped ${dropped} idle-in-transaction connection(s)`);
    process.exitCode = dropped === 1 ? 0 : 1;
  });
};
