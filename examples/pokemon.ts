import { datatap } from "datatap";
import { rest } from "datatap/rest";
import { sqlite } from "datatap/sqlite";
import { DatabaseSync } from "node:sqlite";

const database = new DatabaseSync(process.argv[2] ?? "pokemon.db");

const pokeapi = rest({ baseUrl: "https://pokeapi.co/api/v2" });
const pokemon = pokeapi.resource("pokemon", { params: { limit: 200 }, write: "replace" });

const result = await datatap({ destination: sqlite({ database }) }).run(pokemon);

console.log(`Loaded ${result.resources[0]?.rowCount ?? 0} pokemon`);
console.table(database.prepare("SELECT name, url FROM pokemon LIMIT 5").all());
database.close();
