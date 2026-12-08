import { datatap, resource, RunError } from "@datatap/core";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";

import { sqlite } from "./sqlite.ts";

it("rolls back the transaction it opened when it cannot create its state table", async () => {
  const database = new DatabaseSync(":memory:");

  database.exec("CREATE TABLE filler (id INTEGER)");

  const pages = database.prepare("PRAGMA page_count").get();

  database.exec(`PRAGMA max_page_count = ${String(pages?.["page_count"])}`);

  const error = await datatap({ destination: sqlite({ database }) })
    .run(resource("rows", { load: () => [{ id: 1 }] }))
    .then(
      () => undefined,
      (error_: unknown) => error_,
    );

  expect(error).toBeInstanceOf(RunError);
  expect(database.isTransaction).toBe(false);
  database.close();
});
