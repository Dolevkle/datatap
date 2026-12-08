import { Effect } from "effect";

export const open = (table: string) =>
  Effect.gen(function* () {
    yield* Effect.logInfo(table);

    return table.length;
  });
