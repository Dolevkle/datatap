import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";

import { graphql } from "./graphql.ts";
import type { GraphqlResource, GraphqlResourceOptions } from "./types.ts";

interface Issue {
  readonly id: number;
  readonly title: string;
  readonly author: { readonly login: string };
  readonly updatedAt: string;
}

const IssueSchema: StandardSchemaV1<unknown, Issue> = Schema.toStandardSchemaV1(
  Schema.Struct({
    id: Schema.Finite,
    title: Schema.String,
    author: Schema.Struct({ login: Schema.String }),
    updatedAt: Schema.String,
  }),
);

const api = graphql({ url: "https://api.example.com/graphql" });

describe("graphql resource type contracts", () => {
  it("checks cursor.field and primaryKey against the schema output", () => {
    type Options = GraphqlResourceOptions<Issue>;
    type CursorField = NonNullable<Options["cursor"]>["field"];
    type MergeKey = Extract<Options, { readonly write: "merge" }>["primaryKey"];

    expectTypeOf<"updatedAt">().toExtend<CursorField>();
    expectTypeOf<"author.login">().toExtend<CursorField>();
    expectTypeOf<"missing">().not.toExtend<CursorField>();

    expectTypeOf<"id">().toExtend<MergeKey>();
    expectTypeOf<readonly ["id", "title"]>().toExtend<MergeKey>();
    expectTypeOf<"missing">().not.toExtend<MergeKey>();

    const issues = api.resource("issues", {
      query: "query { issues { nodes { id } } }",
      schema: IssueSchema,
      write: "merge",
      primaryKey: ["id"],
      cursor: { field: "author.login", variable: "since" },
    });

    expect(issues.write).toBe("merge");
    expect(issues.primaryKey).toStrictEqual(["id"]);
    expect(issues.cursor?.field).toBe("author.login");
  });

  it("flows the schema output into filter and the resource type", () => {
    const issues = api.resource("issues", {
      query: "query { issues { nodes { id } } }",
      schema: IssueSchema,
      filter: (record) => {
        expectTypeOf(record).toEqualTypeOf<Issue>();

        return record.id > 0;
      },
    });

    expectTypeOf(issues).toEqualTypeOf<GraphqlResource<"issues", Issue>>();
    expect(issues.name).toBe("issues");
  });

  it("accepts any field and key without a schema, and a toVariable that returns JSON", () => {
    const issues = api.resource("issues", {
      query: "query { issues { nodes { id } } }",
      write: "merge",
      primaryKey: "anything",
      cursor: {
        field: "any.path",
        variable: "since",
        start: 0,
        toVariable: (value) => ({ at: String(value) }),
      },
    });

    expect(issues.cursor?.field).toBe("any.path");
  });
});

interface Comment {
  readonly id: number;
  readonly body: string;
  readonly createdAt: string;
}

const CommentSchema: StandardSchemaV1<unknown, Comment> = Schema.toStandardSchemaV1(
  Schema.Struct({ id: Schema.Finite, body: Schema.String, createdAt: Schema.String }),
);

describe("graphql dependent resource type contracts", () => {
  type Issues = GraphqlResource<"issues", Issue>;
  type Options = GraphqlResourceOptions<Comment, Issues, readonly ["id", "author.login"]>;

  it("maps variables to fields of the parent and nothing else", () => {
    type Mapping = Options["parentVariables"];

    expectTypeOf<{ readonly number: "id" }>().toExtend<Mapping>();
    expectTypeOf<{ readonly login: "author.login" }>().toExtend<Mapping>();
    expectTypeOf<{ readonly number: "missing" }>().not.toExtend<Mapping>();

    const issues = api.resource("issues", {
      query: "query { issues { nodes { id } } }",
      schema: IssueSchema,
    });
    const comments = api.resource("comments", {
      query: "query ($id: Int!) { x }",
      parent: issues,
      parentVariables: { id: "id", login: "author.login" },
      schema: CommentSchema,
    });

    expectTypeOf(comments).toEqualTypeOf<GraphqlResource<"comments", Comment>>();
    expect(comments.name).toBe("comments");
  });

  it("requires parentVariables with a parent and rejects them without one", () => {
    const issues = api.resource("issues", {
      query: "query { issues { nodes { id } } }",
      schema: IssueSchema,
    });
    const orphan = { query: "query { x }", parentVariables: { id: "id" } };
    const adopted = { query: "query { x }", parent: issues };

    expectTypeOf(orphan).not.toExtend<GraphqlResourceOptions<Comment>>();
    expectTypeOf(adopted).not.toExtend<GraphqlResourceOptions<Comment, Issues>>();
    expect(issues.name).toBe("issues");
  });

  it("adds included parent fields as _Name_Field for primaryKey and cursor.field", () => {
    type CursorField = NonNullable<Options["cursor"]>["field"];
    type MergeKey = Extract<Options, { readonly write: "merge" }>["primaryKey"];

    expectTypeOf<"_issues_id">().toExtend<CursorField>();
    expectTypeOf<"_issues_author.login">().toExtend<CursorField>();
    expectTypeOf<"createdAt">().toExtend<CursorField>();
    expectTypeOf<"_issues_missing">().not.toExtend<CursorField>();
    expectTypeOf<readonly ["_issues_id", "id"]>().toExtend<MergeKey>();
    expectTypeOf<"_issues_missing">().not.toExtend<MergeKey>();

    const issues = api.resource("issues", {
      query: "query { issues { nodes { id } } }",
      schema: IssueSchema,
    });
    const comments = api.resource("comments", {
      query: "query ($id: Int!) { x }",
      parent: issues,
      parentVariables: { id: "id" },
      include: ["id", "author.login"],
      schema: CommentSchema,
      write: "merge",
      primaryKey: ["_issues_id", "id"],
      cursor: { field: "_issues_author.login", variable: "since" },
    });

    expect(comments.primaryKey).toStrictEqual(["_issues_id", "id"]);
  });
});
