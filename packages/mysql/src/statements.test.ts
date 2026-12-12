import type { TableSchema } from "@datatap/core";
import { describe, expect, it } from "vite-plus/test";

import { mysqlDialect } from "./dialect.ts";
import { deleteStaged, dropStage, moveRows, stagedRow, stageOf } from "./statements.ts";

const dialect = mysqlDialect("app");

const columns: TableSchema["columns"] = [
  { name: "id", type: "bigint", primaryKey: true },
  { name: "title", type: "text", primaryKey: false },
];

const moved = (writeDisposition: TableSchema["writeDisposition"]) =>
  moveRows(dialect, { name: "tickets", writeDisposition, columns });

const table = (writeDisposition: TableSchema["writeDisposition"]): TableSchema => ({
  name: "tickets",
  writeDisposition,
  columns,
});

describe("the statements that move staged rows", () => {
  it("copies the staged rows into the table, and resolves a key conflict only for a merge table", () => {
    expect([moved("merge"), moved("append"), moved("replace")]).toStrictEqual([
      {
        sql: "INSERT INTO `app`.`tickets` (`id`, `title`) SELECT `id`, `title` FROM `app`.`_datatap_stage` AS new WHERE new.`_datatap_deleted` = 0 ON DUPLICATE KEY UPDATE `title` = new.`title`",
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

  it("updates the key columns on a conflict when a merge table has no other column", () => {
    expect(
      moveRows(dialect, {
        name: "tags",
        writeDisposition: "merge",
        columns: [{ name: "id", type: "bigint", primaryKey: true }],
      }).sql,
    ).toBe(
      "INSERT INTO `app`.`tags` (`id`) SELECT `id` FROM `app`.`_datatap_stage` AS new WHERE new.`_datatap_deleted` = 0 ON DUPLICATE KEY UPDATE `id` = new.`id`",
    );
  });

  it("drops the stage table only when it exists", () => {
    expect(dropStage(dialect)).toStrictEqual({
      sql: "DROP TEMPORARY TABLE IF EXISTS `app`.`_datatap_stage`",
      values: [],
    });
  });

  it("deletes from the table the keys the stage marks as deleted, matching every key column", () => {
    expect(
      deleteStaged(dialect, {
        name: "tickets",
        writeDisposition: "merge",
        columns: [
          { name: "id", type: "bigint", primaryKey: true },
          { name: "region", type: "text", primaryKey: true },
          { name: "title", type: "text", primaryKey: false },
        ],
      }),
    ).toStrictEqual({
      sql: "DELETE target FROM `app`.`tickets` AS target INNER JOIN `app`.`_datatap_stage` AS stage ON target.`id` = stage.`id` AND target.`region` = stage.`region` WHERE stage.`_datatap_deleted` = 1",
      values: [],
    });
  });

  it("gives only a merge stage the deleted flag, and sets it on the rows it stages", () => {
    expect({
      merge: stageOf(table("merge")).columns.map(({ name }) => name),
      append: stageOf(table("append")).columns.map(({ name }) => name),
      live: stagedRow(table("merge"), { id: 1 }, false),
      gone: stagedRow(table("merge"), { id: 1 }, true),
      appended: stagedRow(table("append"), { id: 1 }, false),
    }).toStrictEqual({
      merge: ["id", "title", "_datatap_deleted"],
      append: ["id", "title"],
      live: { id: 1, _datatap_deleted: false },
      gone: { id: 1, _datatap_deleted: true },
      appended: { id: 1 },
    });
  });
});
