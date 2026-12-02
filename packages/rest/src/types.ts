import type { IncrementalValue, WriteOptions } from "@datatap/core";

import type { Auth } from "./auth.ts";
import type { JsonObject, MappedRecord } from "./json.ts";
import type { Paginator } from "./pagination.ts";
import type { ParentOptions } from "./parent.ts";

export interface RetryOptions {
  readonly maxRetries?: number | undefined;
  readonly baseDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
}

export interface ClientOptions {
  readonly baseUrl: string;
  readonly auth?: Auth | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly paginator?: Paginator | undefined;
  readonly retry?: RetryOptions | undefined;
  readonly requestsPerSecond?: number | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

export interface EndpointOptions {
  readonly path: string;
  readonly params?: Readonly<Record<string, string | number | boolean>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly dataPath?: string | undefined;
  readonly paginator?: Paginator | undefined;
}

export interface IncrementalParam {
  readonly field: string;
  readonly param: string;
  readonly start?: IncrementalValue | undefined;
  readonly toParam?: ((value: IncrementalValue) => string) | undefined;
}

export type RestResourceOptions = WriteOptions & {
  readonly name: string;
  readonly endpoint?: string | EndpointOptions | undefined;
  readonly tableName?: string | undefined;
  readonly incremental?: IncrementalParam | undefined;
  readonly map?: ((record: JsonObject) => MappedRecord | undefined) | undefined;
  readonly parent?: ParentOptions | undefined;
};

export interface RestApiOptions {
  readonly name: string;
  readonly client: ClientOptions;
  readonly resources: ReadonlyArray<RestResourceOptions | string>;
}
