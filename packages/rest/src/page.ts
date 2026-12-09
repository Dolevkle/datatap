import type { JsonObject, JsonValue } from "./json.ts";
import type { PageRequest } from "./request.ts";
import type { HttpFailure } from "./timing.ts";

export interface Page {
  readonly request: PageRequest;
  readonly headers: Headers;
  readonly body: JsonValue;
  readonly recordCount: number;
}

export type NextPage =
  | { readonly kind: "next"; readonly request: PageRequest }
  | { readonly kind: "done" }
  | { readonly kind: "invalid"; readonly message: string };

export type Selection =
  | { readonly kind: "records"; readonly records: ReadonlyArray<JsonObject> }
  | { readonly kind: "invalid"; readonly message: string };

export interface PageReader {
  readonly first: (request: PageRequest) => PageRequest;
  readonly select: (body: JsonValue) => Selection;
  readonly next: (page: Page) => NextPage;
  readonly estimatedTotal: (page: Page) => number | undefined;
}

export interface BodyFailure extends HttpFailure {
  readonly message: string;
}

export type BodyFailureOf = (headers: Headers, body: JsonValue) => BodyFailure | undefined;
