import { Effect } from "effect";

import { CancelledError } from "./run-error.ts";

export const whenCancelled = (signal: AbortSignal) =>
  Effect.callback<never, CancelledError>((resume) => {
    const abort = () => {
      resume(Effect.fail(new CancelledError({ message: "The run was cancelled." })));
    };

    if (signal.aborted) {
      abort();

      return;
    }

    signal.addEventListener("abort", abort);

    return Effect.sync(() => {
      signal.removeEventListener("abort", abort);
    });
  });
