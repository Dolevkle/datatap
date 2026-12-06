import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import { rest } from "./rest.ts";
import type { RestResource, RestResourceOptions } from "./types.ts";

interface Customer {
  readonly id: number;
  readonly profile: {
    readonly slug: string;
  };
  readonly updatedAt: string;
}

interface Note {
  readonly noteId: number;
  readonly body: string;
  readonly createdAt: string;
}

const CustomerSchema: StandardSchemaV1<unknown, Customer> = Schema.toStandardSchemaV1(
  Schema.Struct({
    id: Schema.Finite,
    profile: Schema.Struct({
      slug: Schema.String,
    }),
    updatedAt: Schema.String,
  }),
);

const NoteSchema: StandardSchemaV1<unknown, Note> = Schema.toStandardSchemaV1(
  Schema.Struct({
    noteId: Schema.Finite,
    body: Schema.String,
    createdAt: Schema.String,
  }),
);

const api = rest({ baseUrl: "https://api.example.com" });

describe("rest resource type contracts", () => {
  it("checks path placeholders against parent presence and parent fields", () => {
    type Customers = RestResource<"customers", Customer>;

    expectTypeOf<RestResourceOptions<"/customers/{id}", Customer>["path"]>().toEqualTypeOf<
      "{id} needs a parent resource" | undefined
    >();

    expectTypeOf<
      RestResourceOptions<"/notes", Note, Customers>["path"]
    >().toEqualTypeOf<"a resource with a parent needs a {field} placeholder in its path">();

    expectTypeOf<
      RestResourceOptions<"/customers/{missing}/notes", Note, Customers>["path"]
    >().toEqualTypeOf<"{missing} is not a field of the parent">();

    expectTypeOf<
      RestResourceOptions<"/customers/{id}/notes", Note, Customers>["path"]
    >().toEqualTypeOf<"/customers/{id}/notes">();

    expectTypeOf<
      RestResourceOptions<"/customers/{profile.slug}/notes", Note, Customers>["path"]
    >().toEqualTypeOf<"/customers/{profile.slug}/notes">();

    expectTypeOf<RestResourceOptions<"/customers", Customer>["path"]>().toEqualTypeOf<
      "/customers" | undefined
    >();

    const customers = api.resource("customers", { schema: CustomerSchema });
    const byId = api.resource("notes_by_id", {
      parent: customers,
      path: "/customers/{id}/notes",
      schema: NoteSchema,
    });
    const byNested = api.resource("notes_by_slug", {
      parent: customers,
      path: "/customers/{profile.slug}/notes",
      schema: NoteSchema,
    });

    expect(byId.name).toBe("notes_by_id");
    expect(byNested.name).toBe("notes_by_slug");
  });

  it("adds included parent fields as _Name_Field for primaryKey and cursor.field", () => {
    type Customers = RestResource<"customers", Customer>;
    type ChildOptions = RestResourceOptions<
      "/customers/{id}/notes",
      Note,
      Customers,
      readonly ["id", "profile.slug"]
    >;
    type ChildCursorField = NonNullable<ChildOptions["cursor"]>["field"];
    type ChildMergeKey = Extract<ChildOptions, { readonly write: "merge" }>["primaryKey"];

    expectTypeOf<"_customers_id">().toExtend<ChildCursorField>();
    expectTypeOf<"_customers_profile.slug">().toExtend<ChildCursorField>();
    expectTypeOf<"noteId">().toExtend<ChildCursorField>();
    expectTypeOf<"createdAt">().toExtend<ChildCursorField>();
    expectTypeOf<"_customers_missing">().not.toExtend<ChildCursorField>();

    expectTypeOf<"_customers_id">().toExtend<ChildMergeKey>();
    expectTypeOf<readonly ["_customers_id", "noteId"]>().toExtend<ChildMergeKey>();
    expectTypeOf<"_customers_missing">().not.toExtend<ChildMergeKey>();

    const customers = api.resource("customers", { schema: CustomerSchema });
    const notes = api.resource("notes", {
      parent: customers,
      path: "/customers/{id}/notes",
      include: ["id", "profile.slug"],
      schema: NoteSchema,
      write: "merge",
      primaryKey: ["_customers_id", "noteId"],
      cursor: { field: "_customers_profile.slug", param: "since" },
    });

    expect(notes.primaryKey).toStrictEqual(["_customers_id", "noteId"]);
    expect(notes.cursor?.field).toBe("_customers_profile.slug");
  });

  it("flows StandardSchemaV1 output into filter, primaryKey, cursor.field, and child placeholders", () => {
    const customers = api.resource("customers", {
      schema: CustomerSchema,
      filter: (record) => {
        expectTypeOf(record).toEqualTypeOf<Customer>();

        return record.id > 0;
      },
      write: "merge",
      primaryKey: "id",
      cursor: { field: "profile.slug", param: "after" },
    });

    expectTypeOf(customers).toEqualTypeOf<RestResource<"customers", Customer>>();

    type ChildOptionsFromInferred = RestResourceOptions<
      "/customers/{unknown}/notes",
      Note,
      typeof customers
    >;

    expectTypeOf<
      ChildOptionsFromInferred["path"]
    >().toEqualTypeOf<"{unknown} is not a field of the parent">();

    const notes = api.resource("notes", {
      parent: customers,
      path: "/customers/{profile.slug}/notes",
      include: ["id", "profile.slug"],
      schema: NoteSchema,
      filter: (record) => {
        expectTypeOf(record).toEqualTypeOf<Note>();

        return record.body.length > 0;
      },
      write: "merge",
      primaryKey: ["_customers_id", "noteId"],
      cursor: { field: "createdAt", param: "since" },
    });

    expectTypeOf(notes).toEqualTypeOf<RestResource<"notes", Note>>();
    expect(customers.primaryKey).toStrictEqual(["id"]);
    expect(customers.cursor?.field).toBe("profile.slug");
    expect(notes.primaryKey).toStrictEqual(["_customers_id", "noteId"]);
  });

  it("allows window on top-level resources and forbids it when a parent is set", () => {
    type Customers = RestResource<"customers", Customer>;

    expectTypeOf<RestResourceOptions<"/charges", Customer>["window"]>().toExtend<
      { readonly from: string; readonly to: string } | undefined
    >();
    expectTypeOf<
      RestResourceOptions<"/customers/{id}/notes", Note, Customers>["window"]
    >().toEqualTypeOf<undefined>();

    const charges = api.resource("charges", {
      window: {
        from: "created[gte]",
        to: "created[lt]",
        start: "2024-01-01T00:00:00Z",
        size: { days: 30 },
      },
    });

    expect(charges.name).toBe("charges");
  });
});
