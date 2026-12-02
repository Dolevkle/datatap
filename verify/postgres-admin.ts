import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";

export const waitBlocked = async (url: string | undefined) => {
  if (url === undefined) {
    console.error("Pass --postgres <url>");
    process.exit(2);
  }

  const pool = new Pool({ connectionString: url });
  const deadline = Date.now() + 30_000;

  try {
    while (Date.now() < deadline) {
      const { rows } = await pool.query<{ readonly waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
      );

      if ((rows[0]?.waiting ?? 0) > 0) {
        console.log("blocked: a session is waiting on a lock");
        return;
      }

      await delay(100);
    }

    console.error("no session waited on a lock within 30s");
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
};

export const dropIdleTransactions = async (url: string | undefined) => {
  if (url === undefined) {
    console.error("Pass --postgres <url>");
    process.exit(2);
  }

  const pool = new Pool({ connectionString: url });

  try {
    const { rows } = await pool.query<{ readonly pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE state = 'idle in transaction' AND datname = current_database() AND pid <> pg_backend_pid()",
    );

    for (const { pid } of rows) {
      await pool.query("SELECT pg_terminate_backend($1)", [pid]);
    }

    console.log(`dropped ${rows.length} idle-in-transaction connection(s)`);
    process.exitCode = rows.length === 1 ? 0 : 1;
  } finally {
    await pool.end();
  }
};
