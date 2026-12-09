import type { JsonValue } from "./json.ts";
import type { HttpFailure } from "./timing.ts";

export interface BodyFailure extends HttpFailure {
  readonly message: string;
}

export type BodyFailureOf = (headers: Headers, body: JsonValue) => BodyFailure | undefined;
