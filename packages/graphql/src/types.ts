import type { CursorValue, KnownPath, Resource, Writes } from "@datatap/core";
import type { Auth, JsonObject, JsonValue, RetryOptions } from "@datatap/rest";
import type { StandardSchemaV1 } from "@standard-schema/spec";

export interface GraphqlOptions {
  readonly url: string;
  readonly auth?: Auth | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly retry?: RetryOptions | undefined;
  readonly requestsPerSecond?: number | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

declare const ITEM: unique symbol;

export interface GraphqlResource<
  Name extends string = string,
  Item extends object = object,
> extends Resource {
  readonly name: Name;
  readonly [ITEM]?: Item;
}

export type GraphqlResourceOptions<Item extends object = JsonObject> = {
  readonly query: string;
  readonly variables?: JsonObject | undefined;
  readonly dataPath?: string | undefined;
  readonly schema?: StandardSchemaV1<unknown, Item> | undefined;
  readonly filter?: ((record: NoInfer<Item>) => boolean) | undefined;
  readonly table?: string | undefined;
  readonly cursor?:
    | {
        readonly field: KnownPath<NoInfer<Item>>;
        readonly variable: string;
        readonly start?: CursorValue | undefined;
        readonly toVariable?: ((value: CursorValue) => JsonValue) | undefined;
      }
    | undefined;
} & Writes<NoInfer<Item>>;

export interface GraphqlSource {
  readonly resource: <const Name extends string, Item extends object = JsonObject>(
    name: Name,
    options: GraphqlResourceOptions<Item>,
  ) => GraphqlResource<Name, Item>;
}
