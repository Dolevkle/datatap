import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import { resource } from "./resource.ts";
import type { ResourceItems, ResourceOptions, RowOf } from "./resource.ts";
import type { FieldPath, KnownPath, Writes } from "./writes.ts";

interface User {
  readonly id: number;
  readonly email: string;
  readonly meta: {
    readonly updatedAt: string;
    readonly author: {
      readonly name: string;
    } | null;
  };
  readonly tags: ReadonlyArray<string>;
}

interface InferredResource<Items extends ResourceItems, Row> {
  readonly options: ResourceOptions<Items, Row>;
  readonly row?: Row;
}

const inferRow = <Items extends ResourceItems, Row = RowOf<Items>>(
  options: ResourceOptions<Items, Row>,
): InferredResource<Items, Row> => ({ options });

describe("resource type contracts", () => {
  it("requires primaryKey for merge writes and restricts keys to Row", () => {
    expectTypeOf<{ readonly write: "merge" }>().not.toExtend<Writes<User>>();
    expectTypeOf<{ readonly write: "merge"; readonly primaryKey: "id" }>().toExtend<Writes<User>>();
    expectTypeOf<{
      readonly write: "merge";
      readonly primaryKey: readonly ["id", "email"];
    }>().toExtend<Writes<User>>();
    expectTypeOf<{ readonly write: "merge"; readonly primaryKey: "missing" }>().not.toExtend<
      Writes<User>
    >();
    expectTypeOf<{ readonly write: "append" }>().toExtend<Writes<User>>();
    expectTypeOf<{ readonly write: "replace" }>().toExtend<Writes<User>>();
    expectTypeOf<{ readonly write?: undefined }>().toExtend<Writes<User>>();

    const merged = resource("users", {
      write: "merge",
      primaryKey: ["id", "email"],
      load: (): ReadonlyArray<User> => [],
    });

    expect(merged.write).toBe("merge");
    expect(merged.primaryKey).toStrictEqual(["id", "email"]);
  });

  it("accepts deleted only on merge writes and types its row as the resource row", () => {
    const gone = (row: User) => row.tags.length === 0;

    expectTypeOf<{
      readonly write: "merge";
      readonly primaryKey: "id";
      readonly deleted: typeof gone;
    }>().toExtend<Writes<User>>();
    expectTypeOf<{
      readonly write: "merge";
      readonly primaryKey: "id";
      readonly deleted: (row: { readonly missing: true }) => boolean;
    }>().not.toExtend<Writes<User>>();
    expectTypeOf<{ readonly write: "append"; readonly deleted: typeof gone }>().not.toExtend<
      Writes<User>
    >();
    expectTypeOf<{ readonly write: "replace"; readonly deleted: typeof gone }>().not.toExtend<
      Writes<User>
    >();
    expectTypeOf<{ readonly deleted: typeof gone }>().not.toExtend<Writes<User>>();

    const created = resource("users", {
      write: "merge",
      primaryKey: "id",
      deleted: (row) => row.tags.length === 0,
      load: (): ReadonlyArray<User> => [],
    });

    expect(created.deleted).toBeTypeOf("function");
  });

  it("keeps primaryKey and cursor.field constrained to the inferred Row without widening", () => {
    type UserOptions = ResourceOptions<ReadonlyArray<User>>;
    type MergeOptions = Extract<UserOptions, { readonly write: "merge" }>;

    expectTypeOf<MergeOptions["primaryKey"]>().toEqualTypeOf<
      "id" | "email" | "meta" | "tags" | ReadonlyArray<"id" | "email" | "meta" | "tags">
    >();
    expectTypeOf<NonNullable<UserOptions["cursor"]>["field"]>().toEqualTypeOf<FieldPath<User>>();
    expectTypeOf<{
      readonly write: "merge";
      readonly primaryKey: "missing";
      readonly load: () => ReadonlyArray<User>;
    }>().not.toExtend<UserOptions>();
    expectTypeOf<{
      readonly cursor: { readonly field: "meta.missing" };
      readonly load: () => ReadonlyArray<User>;
    }>().not.toExtend<UserOptions>();

    const result = inferRow({
      write: "merge",
      primaryKey: "id",
      cursor: { field: "meta.updatedAt" },
      load: (): ReadonlyArray<User> => [],
    });

    expectTypeOf(result.row).toEqualTypeOf<User | undefined>();

    const created = resource("users", {
      write: "merge",
      primaryKey: "id",
      cursor: { field: "meta.updatedAt" },
      load: (): ReadonlyArray<User> => [],
    });

    expect(created.cursor?.field).toBe("meta.updatedAt");
  });

  it("computes FieldPath dot-paths through nested nullable objects and stops at arrays", () => {
    expectTypeOf<FieldPath<User>>().toEqualTypeOf<
      "id" | "email" | "meta" | "meta.updatedAt" | "meta.author" | "meta.author.name" | "tags"
    >();
    expectTypeOf<KnownPath<User>>().toEqualTypeOf<FieldPath<User>>();
    expectTypeOf<KnownPath<object>>().toEqualTypeOf<string>();

    const created = resource("users", {
      cursor: { field: "meta.author.name" },
      load: (): ReadonlyArray<User> => [],
    });

    expect(created.cursor?.field).toBe("meta.author.name");
  });

  it("unwraps RowOf across Iterable, AsyncIterable, and paged ReadonlyArray loaders", () => {
    expectTypeOf<RowOf<Iterable<User>>>().toEqualTypeOf<User>();
    expectTypeOf<RowOf<AsyncIterable<User>>>().toEqualTypeOf<User>();
    expectTypeOf<RowOf<Iterable<ReadonlyArray<User>>>>().toEqualTypeOf<User>();
    expectTypeOf<RowOf<AsyncIterable<ReadonlyArray<User>>>>().toEqualTypeOf<User>();
    expectTypeOf<RowOf<AsyncGenerator<ReadonlyArray<User>>>>().toEqualTypeOf<User>();

    const fromIterable = resource("iterable_users", {
      write: "merge",
      primaryKey: "id",
      load: (): Iterable<User> => [],
    });
    const fromAsyncIterable = resource("async_users", {
      cursor: { field: "meta.updatedAt" },
      async *load(): AsyncIterable<User> {
        yield* [];
      },
    });
    const fromPages = resource("paged_users", {
      write: "merge",
      primaryKey: "email",
      cursor: { field: "meta.author.name" },
      async *load(): AsyncIterable<ReadonlyArray<User>> {
        yield [];
      },
    });

    expect(fromIterable.primaryKey).toStrictEqual(["id"]);
    expect(fromAsyncIterable.cursor?.field).toBe("meta.updatedAt");
    expect(fromPages.primaryKey).toStrictEqual(["email"]);
  });
});
