import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { engineVersion } from "./index.ts";

describe("engineVersion", () => {
  it.effect("reports the engine version", () =>
    Effect.gen(function* () {
      const version = yield* engineVersion;

      expect(version).toBe("0.0.0");
    }),
  );
});
