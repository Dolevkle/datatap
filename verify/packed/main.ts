import { smoke } from "./smoke.ts";

const { lines, failed } = await smoke(process.argv[2] ?? "");

console.log(lines.join("\n"));
process.exitCode = failed ? 1 : 0;
