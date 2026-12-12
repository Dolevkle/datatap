import type { SqlStatement } from "@datatap/sql";

export const acquireLock = (parts: ReadonlyArray<string>): SqlStatement => ({
  sql: `SELECT GET_LOCK(SHA2(CONCAT_WS('/', ${parts.map(() => "?").join(", ")}), 256), -1) AS granted`,
  values: parts,
});

export const releaseLock = (parts: ReadonlyArray<string>): SqlStatement => ({
  sql: `SELECT RELEASE_LOCK(SHA2(CONCAT_WS('/', ${parts.map(() => "?").join(", ")}), 256)) AS released`,
  values: parts,
});
