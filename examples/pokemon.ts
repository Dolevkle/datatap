import { createPipeline } from "@datatap/core";
import { restApi } from "@datatap/rest";
import { sqlite } from "@datatap/sqlite";
import { DatabaseSync } from "node:sqlite";

const database = new DatabaseSync(process.argv[2] ?? "pokemon.db");

const pokeapi = restApi({
  name: "pokeapi",
  client: { baseUrl: "https://pokeapi.co/api/v2" },
  resources: [
    {
      name: "pokemon",
      writeDisposition: "replace",
      endpoint: { path: "pokemon", params: { limit: 200 } },
    },
  ],
});

const result = await createPipeline({ name: "pokeapi", destination: sqlite({ database }) }).run(
  pokeapi,
);

console.log(`Loaded ${result.resources[0]?.rowCount ?? 0} pokemon`);
console.table(database.prepare("SELECT name, url FROM pokemon LIMIT 5").all());
database.close();
