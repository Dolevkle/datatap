import { Effect } from "effect";

import { CancelledError } from "./run-error.ts";

export const whenCancelled = (pipeline: string, signal: AbortSignal) =>
  Effect.callback<never, CancelledError>((resume) => {
    const abort = () => {
      resume(
        Effect.fail(
          new CancelledError({ pipeline, message: `Pipeline "${pipeline}" was cancelled.` }),
        ),
      );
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
