import { DatabaseSync } from "node:sqlite";
import { Client } from "pg";

import { holdMysqlCommits } from "./mysql/hold-commits.ts";

interface Target {
  readonly sqlite?: string | undefined;
  readonly postgres?: string | undefined;
  readonly mysql?: string | undefined;
  readonly schema: string;
  readonly database: string;
}

const terminated = () =>
  new Promise<void>((resolve) => {
    const alive = setInterval(() => {}, 60_000);

    process.once("SIGTERM", () => {
      clearInterval(alive);
      resolve();
    });
  });

const holdSqliteCommits = async (path: string) => {
  const reader = new DatabaseSync(path);

  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM sqlite_master").get();
  console.log("holding commits");
  await terminated();
  reader.exec("COMMIT");
  reader.close();
  console.log("released commits");
};

const holdPostgresCommits = async (url: string, schema: string) => {
  const client = new Client({ connectionString: url });

  await client.connect();
  await client.query(
    `CREATE OR REPLACE FUNCTION "${schema}".verify_hold_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('${schema}')); RETURN NULL; END $$`,
  );
  await client.query(
    `CREATE CONSTRAINT TRIGGER verify_hold_commit AFTER INSERT ON "${schema}".customers DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "${schema}".verify_hold_commit()`,
  );
  await client.query("SELECT pg_advisory_lock(hashtext($1))", [schema]);
  console.log("holding commits");
  await terminated();
  await client.query("SELECT pg_advisory_unlock(hashtext($1))", [schema]);
  await client.end();
  console.log("released commits");
};

export const holdCommits = async ({ sqlite, postgres, mysql, schema, database }: Target) => {
  if (sqlite !== undefined) {
    await holdSqliteCommits(sqlite);
  } else if (mysql !== undefined) {
    await holdMysqlCommits({ url: mysql, database });
  } else if (postgres === undefined) {
    console.error("Pass --sqlite <file>, --postgres <url> or --mysql <url>");
    process.exitCode = 2;
  } else {
    await holdPostgresCommits(postgres, schema);
  }
};
