import { RunError, datatap } from "datatap";
import { oauth2ClientCredentials, rest } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { DatabaseSync } from "node:sqlite";

const clientId = process.env["CLIENT_ID"];
const clientSecret = process.env["CLIENT_SECRET"];
const tokenUrl = process.env["TOKEN_URL"];
const baseUrl = process.env["API_URL"];

if (
  clientId === undefined ||
  clientSecret === undefined ||
  tokenUrl === undefined ||
  baseUrl === undefined
) {
  console.error(
    "Usage: CLIENT_ID=... CLIENT_SECRET=... TOKEN_URL=https://auth.example.com/oauth/token API_URL=https://api.example.com/v2 vpx examples/oauth2-orders.ts",
  );
  process.exit(1);
}

const database = new DatabaseSync(process.argv[2] ?? "orders.db");

const api = rest({
  baseUrl,
  auth: oauth2ClientCredentials({
    tokenUrl,
    clientId,
    clientSecret,
    scope: process.env["SCOPE"],
    params:
      process.env["AUDIENCE"] === undefined ? undefined : { audience: process.env["AUDIENCE"] },
  }),
});

const orders = api.resource("orders", {
  write: "merge",
  primaryKey: "id",
  cursor: { field: "updated_at", param: "updated_since", start: "2020-01-01T00:00:00Z" },
});

try {
  const result = await datatap({ destination: sqlite({ database }) }).run(orders);

  console.log(`Loaded ${result.resources[0]?.rowCount ?? 0} orders`);
} catch (error) {
  if (!(error instanceof RunError)) {
    throw error;
  }

  console.error(`${error.kind} error: ${error.message}`);
  console.error(error.hint ?? "Retrying will not help.");
  process.exitCode = 1;
}

database.close();
