import { RunError } from "@datatap/core";

import { stateKey } from "./state.ts";
import type { Storage } from "./storage.ts";

export const signalingClaim = (
  inner: Storage,
  table: string,
  claimed: PromiseWithResolvers<void>,
): Storage => {
  let reads = 0;

  return {
    ...inner,
    read: async (key) => {
      const stored = await inner.read(key);

      if (key === stateKey(table)) {
        reads += 1;
      }

      if (reads === 2) {
        claimed.resolve();
      }

      return stored;
    },
  };
};

export const outcome = (run: Promise<unknown>) =>
  run.then(
    () => "committed",
    (error: unknown) =>
      error instanceof RunError ? `${error.kind}: ${error.message}` : String(error),
  );
