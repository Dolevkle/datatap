import { RunError, datatap } from "datatap";
import { bearer, rest } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { DatabaseSync } from "node:sqlite";

const databaseId = process.argv[2];
const token = process.env["NOTION_TOKEN"];

if (databaseId === undefined || token === undefined) {
  console.error(
    "Usage: NOTION_TOKEN=<integration token> vpx examples/notion-database.ts <database id>",
  );
  process.exit(1);
}

const database = new DatabaseSync(process.argv[3] ?? "notion.db");

const notion = rest({
  baseUrl: "https://api.notion.com/v1",
  auth: bearer(token),
  headers: { "notion-version": "2022-06-28" },
  requestsPerSecond: 3,
});

const pages = notion.resource("pages", {
  path: `databases/${databaseId}/query`,
  method: "POST",
  body: { page_size: 100, sorts: [{ timestamp: "last_edited_time", direction: "descending" }] },
  dataPath: "results",
  paginate: { type: "cursor", path: "next_cursor", param: "start_cursor" },
  write: "merge",
  primaryKey: "id",
});

try {
  const result = await datatap({ destination: sqlite({ database }) }).run(pages);

  console.log(`Loaded ${result.resources[0]?.rowCount ?? 0} pages`);
  console.table(
    database
      .prepare("SELECT id, last_edited_time FROM pages ORDER BY last_edited_time DESC LIMIT 5")
      .all(),
  );
} catch (error) {
  if (!(error instanceof RunError)) {
    throw error;
  }

  console.error(`${error.kind} error: ${error.message}`);
  process.exitCode = 1;
}

database.close();
