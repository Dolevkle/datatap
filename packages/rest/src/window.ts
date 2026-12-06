import type { ResolvedEndpoint } from "./records.ts";
import { withParam } from "./request.ts";

export type WindowSize =
  | { readonly days: number; readonly hours?: number | undefined }
  | { readonly hours: number; readonly days?: number | undefined };

export interface WindowOptions {
  readonly from: string;
  readonly to: string;
  readonly start: Date | string;
  readonly size: WindowSize;
  readonly toParam?: ((instant: Date) => string) | undefined;
}

export interface WindowPlan {
  readonly from: string;
  readonly to: string;
  readonly start: number;
  readonly stepMs: number;
  readonly toParam: (instant: Date) => string;
}

interface Span {
  readonly start: number;
  readonly end: number;
}

export function* spansOf(start: number, end: number, stepMs: number): Generator<Span> {
  for (let from = start; from < end; from += stepMs) {
    yield { start: from, end: Math.min(from + stepMs, end) };
  }
}

export const keyOf = (span: Span) => new Date(span.start).toISOString();

export const windowEndpoint = (
  endpoint: ResolvedEndpoint,
  plan: WindowPlan,
  span: Span,
): ResolvedEndpoint => ({
  ...endpoint,
  request: withParam(
    withParam(endpoint.request, plan.from, plan.toParam(new Date(span.start))),
    plan.to,
    plan.toParam(new Date(span.end)),
  ),
});
