import { Context, Effect, Layer } from "effect";

import { describeCause } from "../errors.ts";

/** What `onProgress` receives while a run loads data. Row counts are per resource. */
export type ProgressEvent =
  | { readonly kind: "resource-started"; readonly resource: string }
  | {
      readonly kind: "batch-loaded";
      readonly resource: string;
      readonly rows: number;
      readonly totalRows: number;
    }
  | { readonly kind: "resource-finished"; readonly resource: string; readonly totalRows: number };

export class Progress extends Context.Service<
  Progress,
  { readonly report: (event: ProgressEvent) => Effect.Effect<void> }
>()("@datatap/core/engine/Progress") {
  static readonly layer = (onProgress: ((event: ProgressEvent) => void) | undefined) =>
    Layer.succeed(Progress)(
      Progress.of({
        report: (event) =>
          onProgress === undefined
            ? Effect.void
            : Effect.try({ try: () => onProgress(event), catch: describeCause }).pipe(
                Effect.ignore({ log: "Warn", message: "onProgress threw; the run continues" }),
              ),
      }),
    );
}
