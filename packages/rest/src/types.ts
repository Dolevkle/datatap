import type { CursorValue, FieldPath, KnownPath, Resource, Writes } from "@datatap/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";

import type { Auth } from "./auth.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import type { Paginate } from "./pagination.ts";
import type { WindowOptions } from "./window.ts";

export interface RetryOptions {
  readonly maxRetries?: number | undefined;
  readonly baseDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
}

export interface RestOptions {
  readonly baseUrl: string;
  readonly auth?: Auth | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly paginate?: Paginate | undefined;
  readonly retry?: RetryOptions | undefined;
  readonly requestsPerSecond?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

declare const ITEM: unique symbol;

export interface RestResource<
  Name extends string = string,
  Item extends object = object,
> extends Resource {
  readonly name: Name;
  readonly [ITEM]?: Item;
}

type Placeholders<Path extends string> = Path extends `${string}{${infer Field}}${infer Rest}`
  ? Field | Placeholders<Rest>
  : never;

export type ItemOf<Parent> = Parent extends RestResource<string, infer Item> ? Item : never;

type Included<Parent, Include extends ReadonlyArray<string>> =
  Parent extends RestResource<infer Name>
    ? { readonly [Field in Include[number] as `_${Name}_${Field}`]: JsonValue }
    : unknown;

type UnknownPlaceholders<Path extends string, Parent> = Exclude<
  Placeholders<Path>,
  FieldPath<ItemOf<Parent>>
>;

type CheckedPath<Path extends string, Parent> = string extends Path
  ? Path
  : [Parent] extends [undefined]
    ? [Placeholders<Path>] extends [never]
      ? Path
      : `{${Placeholders<Path>}} needs a parent resource`
    : [Placeholders<Path>] extends [never]
      ? "a resource with a parent needs a {field} placeholder in its path"
      : [UnknownPlaceholders<Path, Parent>] extends [never]
        ? Path
        : `{${UnknownPlaceholders<Path, Parent>}} is not a field of the parent`;

type ParentPath<Parent> = [Parent] extends [undefined] ? unknown : { readonly path: string };

type Row<Item, Parent, Include extends ReadonlyArray<string>> = Item & Included<Parent, Include>;

type WindowShape<Parent> = [Parent] extends [undefined]
  ? { readonly window?: WindowOptions | undefined }
  : { readonly window?: undefined };

interface RequestShape {
  readonly method?: "GET" | "POST" | undefined;
  readonly body?: JsonObject | undefined;
}

export type RestResourceOptions<
  Path extends string = string,
  Item extends object = JsonObject,
  Parent = undefined,
  Include extends ReadonlyArray<string> = [],
> = {
  readonly path?: CheckedPath<Path, NoInfer<Parent>> | undefined;
  readonly parent?: Parent;
  readonly include?: Include | undefined;
  readonly params?: Readonly<Record<string, string | number | boolean>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly dataPath?: string | undefined;
  readonly paginate?: Paginate | undefined;
  readonly schema?: StandardSchemaV1<unknown, Item> | undefined;
  readonly filter?: ((record: NoInfer<Item>) => boolean) | undefined;
  readonly table?: string | undefined;
  readonly cursor?:
    | {
        readonly field: KnownPath<Row<NoInfer<Item>, NoInfer<Parent>, NoInfer<Include>>>;
        readonly param: string;
        readonly start?: CursorValue | undefined;
        readonly toParam?: ((value: CursorValue) => string) | undefined;
      }
    | undefined;
} & RequestShape &
  Writes<Row<NoInfer<Item>, NoInfer<Parent>, NoInfer<Include>>> &
  ParentPath<NoInfer<Parent>> &
  WindowShape<NoInfer<Parent>>;

export interface RestSource {
  readonly resource: <
    const Name extends string,
    const Path extends string = Name,
    Item extends object = JsonObject,
    Parent extends RestResource | undefined = undefined,
    const Include extends ReadonlyArray<FieldPath<ItemOf<Parent>>> = [],
  >(
    name: Name,
    options?: RestResourceOptions<Path, Item, Parent, Include>,
  ) => RestResource<Name, Item>;
}
