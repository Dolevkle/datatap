import type { CursorValue, WriteOptions } from "@datatap/core";

import type { Auth } from "./auth.ts";
import type { JsonObject, MappedRecord } from "./json.ts";
import type { Paginator } from "./pagination.ts";

/** Retry policy for 408, 429, 5xx and network errors: exponential backoff with jitter, honoring `Retry-After`. */
export interface RetryOptions {
  readonly maxRetries?: number | undefined;
  readonly baseDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
}

/** Settings shared by every resource of one API. */
export interface ClientOptions {
  readonly baseUrl: string;
  readonly auth?: Auth | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly paginator?: Paginator | undefined;
  readonly retry?: RetryOptions | undefined;
  readonly requestsPerSecond?: number | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

/** One endpoint. `path` is resolved against the client's `baseUrl`. */
export interface EndpointOptions {
  readonly path: string;
  readonly params?: Readonly<Record<string, string | number | boolean>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly dataPath?: string | undefined;
  readonly paginator?: Paginator | undefined;
}

/**
 * Incremental loading. `field` is the record field that grows as data changes (such as
 * `updated_at`). Its last loaded value is sent as the `param` query parameter; `start` is used on
 * the first run.
 */
export interface IncrementalParam {
  readonly field: string;
  readonly param: string;
  readonly start?: CursorValue | undefined;
  readonly toParam?: ((value: CursorValue) => string) | undefined;
}

/**
 * One REST resource. `endpoint` defaults to the resource name as the path. `map` reshapes or drops
 * records before loading, and must keep the `primaryKey` and incremental `cursor` fields.
 */
export type RestResourceOptions = WriteOptions & {
  readonly name: string;
  readonly endpoint?: string | EndpointOptions | undefined;
  readonly tableName?: string | undefined;
  readonly incremental?: IncrementalParam | undefined;
  readonly map?: ((record: JsonObject) => MappedRecord | undefined) | undefined;
};

/** Options for {@link restApi}. A plain string in `resources` is shorthand for `{ name }`. */
export interface RestApiOptions {
  readonly name: string;
  readonly client: ClientOptions;
  readonly resources: ReadonlyArray<RestResourceOptions | string>;
}
