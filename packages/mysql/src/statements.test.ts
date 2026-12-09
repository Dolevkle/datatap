import type { TableSchema } from "@datatap/core";
import { describe, expect, it } from "vite-plus/test";

import { mysqlDialect } from "./dialect.ts";
import { dropStage, moveRows } from "./statements.ts";

const dialect = mysqlDialect("app");

const columns: TableSchema["columns"] = [
  { name: "id", type: "bigint", primaryKey: true },
  { name: "title", type: "text", primaryKey: false },
];

const moved = (writeDisposition: TableSchema["writeDisposition"]) =>
  moveRows(dialect, { name: "tickets", writeDisposition, columns });

describe("the statements that move staged rows", () => {
  it("copies the staged rows into the table, and resolves a key conflict only for a merge table", () => {
    expect([moved("merge"), moved("append"), moved("replace")]).toStrictEqual([
      {
        sql: "INSERT INTO `app`.`tickets` (`id`, `title`) SELECT `id`, `title` FROM `app`.`_datatap_stage` AS new ON DUPLICATE KEY UPDATE `title` = new.`title`",
        values: [],
      },
      {
        sql: "INSERT INTO `app`.`tickets` (`id`, `title`) SELECT `id`, `title` FROM `app`.`_datatap_stage`",
        values: [],
      },
      {
        sql: "INSERT INTO `app`.`tickets` (`id`, `title`) SELECT `id`, `title` FROM `app`.`_datatap_stage`",
        values: [],
      },
    ]);
  });

  it("drops the stage table only when it exists", () => {
    expect(dropStage(dialect)).toStrictEqual({
      sql: "DROP TEMPORARY TABLE IF EXISTS `app`.`_datatap_stage`",
      values: [],
    });
  });
});
