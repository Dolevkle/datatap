import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { getEventListeners } from "node:events";
import { DatabaseSync } from "node:sqlite";

import { sqlite } from "./sqlite.ts";

const Ending = Schema.Literals(["loads", "fails", "is cancelled"]);

const Endings = Schema.Array(Ending).check(Schema.isMinLength(1), Schema.isMaxLength(5));

describe("runs that share one AbortSignal", () => {
  it.effect.prop("leave no abort listener on it, however each run ends", [Endings], ([endings]) =>
    Effect.promise(async () => {
      const database = new DatabaseSync(":memory:");
      const tap = datatap({ destination: sqlite({ database }) });
      const shared = new AbortController();
      const observed: Array<{ readonly outcome: string; readonly listeners: number }> = [];

      for (const ending of endings) {
        const controller = ending === "is cancelled" ? new AbortController() : shared;
        const outcome = await tap
          .run(
            resource("items", {
              *load() {
                if (ending === "fails") {
                  throw new Error("The source failed.");
                }

                if (ending === "is cancelled") {
                  controller.abort();
                }

                yield { id: 1 };
              },
            }),
            { signal: controller.signal },
          )
          .then(
            () => "loaded",
            () => "failed",
          );

        observed.push({ outcome, listeners: getEventListeners(controller.signal, "abort").length });
      }

      database.close();

      expect(observed).toStrictEqual(
        endings.map((ending) => ({
          outcome: ending === "loads" ? "loaded" : "failed",
          listeners: 0,
        })),
      );
    }),
  );
});
