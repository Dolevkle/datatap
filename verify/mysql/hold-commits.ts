import { quoted, withConnection } from "./target.ts";
import type { MysqlTarget } from "./target.ts";

const terminated = () =>
  new Promise<void>((resolve) => {
    const alive = setInterval(() => {}, 60_000);

    process.once("SIGTERM", () => {
      clearInterval(alive);
      resolve();
    });
  });

export const holdMysqlCommits = ({ url, database }: MysqlTarget) =>
  withConnection(url, async (connection) => {
    await connection.query(`LOCK TABLES ${quoted(database)}.${quoted("customers")} WRITE`);
    console.log("holding commits");
    await terminated();
    await connection.query("UNLOCK TABLES");
    console.log("released commits");
  });
