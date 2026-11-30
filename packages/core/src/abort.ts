import { Effect } from "effect";

export const whenAborted = <E>(signal: AbortSignal | undefined, onAbort: () => E) =>
  signal === undefined
    ? Effect.never
    : Effect.callback<never, E>((resume) => {
        const abort = () => {
          resume(Effect.fail(onAbort()));
        };

        if (signal.aborted) {
          abort();

          return;
        }

        signal.addEventListener("abort", abort, { once: true });

        return Effect.sync(() => {
          signal.removeEventListener("abort", abort);
        });
      });
