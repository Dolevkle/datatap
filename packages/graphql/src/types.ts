import type { CursorValue, FieldPath, KnownPath, Resource, Writes } from "@datatap/core";
import type { Auth, JsonObject, JsonValue, RetryOptions } from "@datatap/rest";
import type { StandardSchemaV1 } from "@standard-schema/spec";

export interface GraphqlOptions {
  readonly url: string;
  readonly auth?: Auth | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly retry?: RetryOptions | undefined;
  readonly requestsPerSecond?: number | undefined;
  readonly concurrency?: number | undefined;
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

export type ItemOf<Parent> = Parent extends GraphqlResource<string, infer Item> ? Item : never;

type Included<Parent, Include extends ReadonlyArray<string>> =
  Parent extends GraphqlResource<infer Name>
    ? { readonly [Field in Include[number] as `_${Name}_${Field}`]: JsonValue }
    : unknown;

type Row<Item, Parent, Include extends ReadonlyArray<string>> = Item & Included<Parent, Include>;

type ParentVariables<Parent> = [Parent] extends [undefined]
  ? { readonly parentVariables?: undefined }
  : { readonly parentVariables: Readonly<Record<string, FieldPath<ItemOf<Parent>>>> };

export type GraphqlResourceOptions<
  Item extends object = JsonObject,
  Parent = undefined,
  Include extends ReadonlyArray<string> = [],
> = {
  readonly query: string;
  readonly variables?: JsonObject | undefined;
  readonly dataPath?: string | undefined;
  readonly parent?: Parent;
  readonly include?: Include | undefined;
  readonly schema?: StandardSchemaV1<unknown, Item> | undefined;
  readonly filter?: ((record: NoInfer<Item>) => boolean) | undefined;
  readonly table?: string | undefined;
  readonly cursor?:
    | {
        readonly field: KnownPath<Row<NoInfer<Item>, NoInfer<Parent>, NoInfer<Include>>>;
        readonly variable: string;
        readonly start?: CursorValue | undefined;
        readonly toVariable?: ((value: CursorValue) => JsonValue) | undefined;
      }
    | undefined;
} & Writes<Row<NoInfer<Item>, NoInfer<Parent>, NoInfer<Include>>> &
  ParentVariables<NoInfer<Parent>>;

export interface GraphqlSource {
  readonly resource: <
    const Name extends string,
    Item extends object = JsonObject,
    Parent extends GraphqlResource | undefined = undefined,
    const Include extends ReadonlyArray<FieldPath<ItemOf<Parent>>> = [],
  >(
    name: Name,
    options: GraphqlResourceOptions<Item, Parent, Include>,
  ) => GraphqlResource<Name, Item>;
}
