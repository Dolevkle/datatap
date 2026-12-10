import type { JsonObject, JsonValue } from "@datatap/rest";
import type { PageRequest } from "@datatap/rest/internal";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { connectionReader } from "./connection.ts";
import {
  Cursor,
  DataPath,
  ENDPOINT,
  Item,
  Items,
  Variables,
  dataAt,
  pageOf,
  postOf,
  QUERY,
  variablesOf,
} from "./connection.test-utils.ts";

const Slots = Schema.Array(Schema.Boolean).check(Schema.isMaxLength(6));

const withNulls = (items: ReadonlyArray<Item>, nulls: ReadonlyArray<boolean>) =>
  items.flatMap((item, index) => (nulls[index] === true ? [null, item] : [item]));

const pageWith = (body: JsonValue) => pageOf(postOf(QUERY, {}), body);

const MORE = { hasNextPage: true } as const;

const Scalar = Schema.Union([Schema.String, Schema.Int, Schema.Boolean]);

const nextOf = (
  dataPath: string,
  value: JsonValue,
  entries: typeof Variables.Type,
  query = QUERY,
) => {
  const request = postOf(query, variablesOf(entries));

  return {
    request,
    next: connectionReader(dataPath).next(pageOf(request, dataAt(dataPath, value))),
  };
};

describe("connectionReader", () => {
  it.prop(
    "reads nothing and ends when nothing, or null, is at the path, or the path is missing",
    [DataPath, Schema.Literals(["null", "missing", "no-data"])],
    ([dataPath, absence]) => {
      const reader = connectionReader(dataPath);
      const body: JsonValue =
        absence === "null"
          ? dataAt(dataPath, null)
          : absence === "missing"
            ? { data: {} }
            : { errors: [] };
      expect({ selection: reader.select(body), next: reader.next(pageWith(body)) }).toStrictEqual({
        selection: { kind: "records", records: [] },
        next: { kind: "done" },
      });
    },
  );

  it.prop("reads an array's items and ends", [DataPath, Items], ([dataPath, items]) => {
    const reader = connectionReader(dataPath);
    const body = dataAt(dataPath, items);

    expect({
      selection: reader.select(body),
      next: reader.next(pageOf(postOf(QUERY, {}), body)),
    }).toStrictEqual({ selection: { kind: "records", records: items }, next: { kind: "done" } });
  });

  it.prop(
    "rejects an array with an item that is not an object, even a null one, and says where",
    [DataPath, Items, Scalar, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))],
    ([dataPath, items, bad, at]) => {
      const list: Array<JsonValue> = [...items];

      list.splice(Math.min(at, list.length), 0, bad);

      expect(connectionReader(dataPath).select(dataAt(dataPath, list))).toMatchObject({
        kind: "invalid",
        message: expect.stringContaining(`data.${dataPath}`),
      });
      expect(connectionReader(dataPath).select(dataAt(dataPath, [...items, null]))).toMatchObject({
        kind: "invalid",
      });
    },
  );

  it.prop(
    "reads a connection's nodes, skips null nodes, and pages by pageInfo",
    [DataPath, Items, Slots, Cursor, Variables, Schema.Boolean],
    ([dataPath, items, nulls, endCursor, entries, more]) => {
      const nodes = withNulls(items, nulls);
      const value = {
        nodes,
        pageInfo: more ? { ...MORE, endCursor } : { hasNextPage: false, endCursor },
      };
      const { request, next } = nextOf(dataPath, value, entries);

      expect(connectionReader(dataPath).select(dataAt(dataPath, value))).toStrictEqual({
        kind: "records",
        records: items,
      });
      expect(next).toStrictEqual(
        more
          ? {
              kind: "next",
              request: {
                ...request,
                body: { query: QUERY, variables: { ...variablesOf(entries), after: endCursor } },
              },
            }
          : { kind: "done" },
      );
    },
  );

  it.prop(
    "prefers nodes to edges, and reads edges' nodes, skipping null edges and null nodes",
    [DataPath, Items, Slots, Slots, Cursor, Variables],
    ([dataPath, items, nullEdges, nullNodes, endCursor, entries]) => {
      const edges = items.flatMap((item, index) => [
        ...(nullEdges[index] === true ? [null] : []),
        ...(nullNodes[index] === true ? [{ cursor: "x", node: null }] : []),
        { cursor: "c", node: item },
      ]);
      const value = { edges, pageInfo: { ...MORE, endCursor } };
      const { request, next } = nextOf(dataPath, value, entries);

      expect(connectionReader(dataPath).select(dataAt(dataPath, value))).toStrictEqual({
        kind: "records",
        records: items,
      });
      expect(next).toStrictEqual({
        kind: "next",
        request: {
          ...request,
          body: { query: QUERY, variables: { ...variablesOf(entries), after: endCursor } },
        },
      });
      expect(
        connectionReader(dataPath).select(
          dataAt(dataPath, { nodes: [{ id: 0 }], edges, pageInfo: { ...MORE, endCursor } }),
        ),
      ).toStrictEqual({ kind: "records", records: [{ id: 0 }] });
    },
  );

  it.prop(
    "rejects an edge that is not an object and an edge without a node object, and tells the user to select node",
    [DataPath, Items, Scalar, Schema.Literals(["scalar-edge", "scalar-node", "no-node"])],
    ([dataPath, items, bad, defect]) => {
      const broken: JsonValue =
        defect === "scalar-edge" ? bad : defect === "scalar-node" ? { node: bad } : { cursor: "c" };
      const edges: Array<JsonValue> = [...items.map((node) => ({ node })), broken];

      expect(
        connectionReader(dataPath).select(dataAt(dataPath, { edges, pageInfo: MORE })),
      ).toMatchObject({ kind: "invalid", message: expect.stringContaining("edges") });
    },
  );

  it.prop(
    "rejects a nodes or edges item that is not an object",
    [DataPath, Items, Scalar, Schema.Literals(["nodes", "edges"])],
    ([dataPath, items, bad, form]) => {
      const value =
        form === "nodes"
          ? { nodes: [...items, bad] }
          : { edges: [...items.map((node) => ({ node })), { node: bad }] };

      expect(connectionReader(dataPath).select(dataAt(dataPath, value))).toMatchObject({
        kind: "invalid",
      });
    },
  );

  it.prop(
    "rejects a pageInfo without records and tells the user to select nodes or edges",
    [DataPath, Cursor, Schema.Literals(["only", "null-nodes", "text-nodes", "null-edges"])],
    ([dataPath, endCursor, defect]) => {
      const pageInfo = { hasNextPage: true, endCursor };
      const value: JsonObject =
        defect === "only"
          ? { pageInfo }
          : defect === "null-nodes"
            ? { nodes: null, pageInfo }
            : defect === "text-nodes"
              ? { nodes: endCursor, pageInfo }
              : { edges: null, pageInfo };
      const reader = connectionReader(dataPath);
      const body = dataAt(dataPath, value);

      expect({
        selection: reader.select(body),
        next: reader.next(pageOf(postOf(QUERY, {}), body)),
      }).toMatchObject({
        selection: {
          kind: "invalid",
          message: expect.stringContaining("nodes { ... } or edges { node { ... } }"),
        },
        next: { kind: "invalid" },
      });
    },
  );

  it.prop(
    "reads any other object as one record and ends, and rejects a scalar",
    [DataPath, Item, Schema.Union([Schema.String, Schema.Int, Schema.Boolean])],
    ([dataPath, item, scalar]) => {
      const reader = connectionReader(dataPath);
      const single = dataAt(dataPath, item);
      const scalarBody = dataAt(dataPath, scalar);

      expect({
        single: [reader.select(single), reader.next(pageWith(single))],
        scalar: [reader.select(scalarBody), reader.next(pageWith(scalarBody))],
      }).toMatchObject({
        single: [{ kind: "records", records: [item] }, { kind: "done" }],
        scalar: [{ kind: "invalid" }, { kind: "done" }],
      });
    },
  );

  it.prop(
    "rejects a connection without a boolean hasNextPage and tells the user to add pageInfo",
    [
      DataPath,
      Items,
      Schema.Literals(["missing", "null", "list", "text", "number", "no-flag", "text-flag"]),
    ],
    ([dataPath, items, defect]) => {
      const pageInfo: JsonValue | undefined =
        defect === "missing"
          ? undefined
          : defect === "null"
            ? null
            : defect === "list"
              ? [true]
              : defect === "text"
                ? "yes"
                : defect === "number"
                  ? 1
                  : defect === "no-flag"
                    ? { endCursor: "c" }
                    : { hasNextPage: "true", endCursor: "c" };
      const { next } = nextOf(
        dataPath,
        pageInfo === undefined ? { nodes: items } : { nodes: items, pageInfo },
        [],
      );

      expect(next).toMatchObject({
        kind: "invalid",
        message: expect.stringContaining("pageInfo { hasNextPage endCursor }"),
      });
    },
  );

  it.prop(
    "rejects hasNextPage without a usable endCursor",
    [DataPath, Items, Schema.Literals(["missing", "null", "empty", "number"])],
    ([dataPath, items, defect]) => {
      const pageInfo: JsonObject =
        defect === "missing"
          ? { hasNextPage: true }
          : defect === "null"
            ? { hasNextPage: true, endCursor: null }
            : defect === "empty"
              ? { hasNextPage: true, endCursor: "" }
              : { hasNextPage: true, endCursor: 7 };
      const { next } = nextOf(dataPath, { nodes: items, pageInfo }, []);

      expect(next).toMatchObject({
        kind: "invalid",
        message: expect.stringContaining("endCursor"),
      });
    },
  );

  it.prop(
    "rejects more pages when the query does not declare $after, whatever else it says, and accepts it wherever it does",
    [
      DataPath,
      Cursor,
      Schema.Literals([
        "query ($owner: String!) { repository { id } }",
        "query ($afterward: String) { repository { id } }",
        "query { repository { issues(after: null) { id } } }",
        "query ($first: Int) { x }",
      ]),
      Schema.Literals([
        "query ($after: String) { x }",
        "query($a: Int,$after:String){ x }",
        "query ($owner: String!, $after: String, $first: Int) { x }",
        "query Q($after:String!){x(after:$after)}",
      ]),
    ],
    ([dataPath, endCursor, without, declared]) => {
      const value = { nodes: [], pageInfo: { hasNextPage: true, endCursor } };

      expect({
        without: nextOf(dataPath, value, [], without).next,
        declared: nextOf(dataPath, value, [], declared).next.kind,
      }).toMatchObject({
        without: { kind: "invalid", message: expect.stringContaining("$after") },
        declared: "next",
      });
    },
  );

  it.prop(
    "rejects more pages when the request's query is not text, even if its text form names $after",
    [DataPath, Cursor],
    ([dataPath, endCursor]) => {
      const request: PageRequest = {
        method: "POST",
        url: new URL(ENDPOINT),
        body: { query: ["$after"], variables: {} },
      };
      const body = dataAt(dataPath, { nodes: [], pageInfo: { hasNextPage: true, endCursor } });

      expect(connectionReader(dataPath).next(pageOf(request, body))).toMatchObject({
        kind: "invalid",
      });
    },
  );

  it.prop(
    "rejects more pages when the endpoint redirected the POST to a GET",
    [DataPath, Cursor],
    ([dataPath, endCursor]) => {
      const reader = connectionReader(dataPath);
      const body = dataAt(dataPath, { nodes: [], pageInfo: { hasNextPage: true, endCursor } });
      const next = reader.next(
        pageOf({ method: "GET", url: new URL("https://api.example.com/graphql") }, body),
      );

      expect(next).toMatchObject({ kind: "invalid", message: expect.stringContaining("GET") });
    },
  );

  it.prop(
    "starts at the request it is given and estimates no total",
    [DataPath, Variables, Items],
    ([dataPath, entries, items]) => {
      const reader = connectionReader(dataPath);
      const request = postOf(QUERY, variablesOf(entries));

      expect({
        first: reader.first(request),
        total: reader.estimatedTotal(pageOf(request, dataAt(dataPath, { nodes: items }))),
      }).toStrictEqual({ first: request, total: undefined });
    },
  );

  describe("nested connections", () => {
    const Form = Schema.Literals(["nodes", "edges", "list", "single"]);
    const Place = Schema.Literals(["field", "deep", "in-array"]);
    const Quiet = Schema.Literals([
      "no-more",
      "flag-text",
      "flag-missing",
      "pageinfo-null",
      "pageinfo-text",
      "pageinfo-list",
      "absent",
    ]);
    const Position = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }));

    const nestedValue = (place: typeof Place.Type, connection: JsonValue): JsonObject =>
      place === "field"
        ? { comments: connection }
        : place === "deep"
          ? { author: { repos: connection } }
          : { groups: [{ label: "a" }, connection] };

    const suffixOf = (place: typeof Place.Type) =>
      place === "field" ? ".comments" : place === "deep" ? ".author.repos" : ".groups[1]";

    const quietConnection = (kind: typeof Quiet.Type): JsonValue | undefined => {
      switch (kind) {
        case "no-more": {
          return { nodes: [], pageInfo: { hasNextPage: false } };
        }
        case "flag-text": {
          return { nodes: [], pageInfo: { hasNextPage: "true" } };
        }
        case "flag-missing": {
          return { nodes: [], pageInfo: { endCursor: "c" } };
        }
        case "pageinfo-null": {
          return { nodes: [], pageInfo: null };
        }
        case "pageinfo-text": {
          return { nodes: [], pageInfo: "more" };
        }
        case "pageinfo-list": {
          return { nodes: [], pageInfo: [{ hasNextPage: true }] };
        }
        case "absent": {
          return { nodes: [] };
        }
      }
    };

    const bodyOf = (
      dataPath: string,
      form: typeof Form.Type,
      records: ReadonlyArray<JsonObject>,
      lead: boolean,
    ) => {
      const pageInfo = { hasNextPage: false };

      switch (form) {
        case "nodes": {
          return dataAt(dataPath, { nodes: lead ? [null, ...records] : records, pageInfo });
        }
        case "edges": {
          const edges = records.map((node) => ({ cursor: "c", node }));

          return dataAt(dataPath, { edges: lead ? [null, ...edges] : edges, pageInfo });
        }
        case "list": {
          return dataAt(dataPath, records);
        }
        case "single": {
          return dataAt(dataPath, records[0] ?? {});
        }
      }
    };

    const pathOf = (dataPath: string, form: typeof Form.Type, index: number, lead: boolean) => {
      const slot = lead && (form === "nodes" || form === "edges") ? index + 1 : index;

      switch (form) {
        case "nodes": {
          return `data.${dataPath}.nodes[${slot}]`;
        }
        case "edges": {
          return `data.${dataPath}.edges[${slot}].node`;
        }
        case "list": {
          return `data.${dataPath}[${slot}]`;
        }
        case "single": {
          return `data.${dataPath}`;
        }
      }
    };

    it.prop(
      "rejects a record whose nested connection has more pages, names its path, and gives both ways out",
      [DataPath, Form, Place, Items, Position, Schema.Boolean, Cursor],
      ([dataPath, form, place, items, position, lead, endCursor]) => {
        const records: Array<JsonObject> = [{ id: 0, title: "a" }, ...items];
        const index = form === "single" ? 0 : position % records.length;
        const connection = { nodes: [], pageInfo: { hasNextPage: true, endCursor } };

        records[index] = { ...records[index], ...nestedValue(place, connection) };

        const selection = connectionReader(dataPath).select(bodyOf(dataPath, form, records, lead));
        const path = `${pathOf(dataPath, form, index, lead)}${suffixOf(place)}`;

        expect(selection).toMatchObject({ kind: "invalid" });
        expect(selection.kind === "invalid" ? selection.message : "").toContain(
          `${path} has more pages`,
        );
        expect(selection.kind === "invalid" ? selection.message : "").toMatch(
          /parent.*leave pageInfo out of the nested selection/,
        );
      },
    );

    it.prop(
      "keeps the records of a nested connection that does not announce more pages",
      [DataPath, Form, Place, Items, Quiet, Schema.Boolean],
      ([dataPath, form, place, items, quiet, lead]) => {
        const records: Array<JsonObject> = [{ id: 0, title: "a" }, ...items].map((record) => {
          const connection = quietConnection(quiet);

          return connection === undefined
            ? record
            : { ...record, ...nestedValue(place, connection) };
        });
        const expected = form === "single" ? records.slice(0, 1) : records;

        expect(
          connectionReader(dataPath).select(bodyOf(dataPath, form, records, lead)),
        ).toStrictEqual({
          kind: "records",
          records: expected,
        });
      },
    );

    it.prop(
      "still pages the top-level connection by its own pageInfo when a nested one is quiet",
      [DataPath, Items, Cursor],
      ([dataPath, items, endCursor]) => {
        const value = {
          nodes: items.map((item) => ({ ...item, comments: { nodes: [] } })),
          pageInfo: { hasNextPage: true, endCursor },
        };

        expect(nextOf(dataPath, value, []).next).toMatchObject({ kind: "next" });
      },
    );
  });

  describe("estimatedTotal", () => {
    const Count = Schema.Int.check(
      Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    );
    const Unusable = Schema.Union([
      Schema.Int.check(Schema.isBetween({ minimum: -50, maximum: -1 })),
      Schema.Literals([1.5, Number.MAX_SAFE_INTEGER + 2, "4", true]),
      Schema.Null,
    ]);

    it.prop(
      "is the totalCount of a nodes or edges connection when it is a non-negative safe integer",
      [DataPath, Items, Count, Schema.Literals(["nodes", "edges"])],
      ([dataPath, items, totalCount, form]) => {
        const value =
          form === "nodes"
            ? { nodes: items, totalCount }
            : { edges: items.map((node) => ({ node })), totalCount };

        expect(connectionReader(dataPath).estimatedTotal(pageWith(dataAt(dataPath, value)))).toBe(
          totalCount,
        );
      },
    );

    it.prop(
      "is undefined for a totalCount that is not a non-negative safe integer, or a missing one",
      [DataPath, Items, Unusable, Schema.Literals(["nodes", "edges"])],
      ([dataPath, items, totalCount, form]) => {
        const records =
          form === "nodes" ? { nodes: items } : { edges: items.map((node) => ({ node })) };
        const reader = connectionReader(dataPath);

        expect([
          reader.estimatedTotal(pageWith(dataAt(dataPath, { ...records, totalCount }))),
          reader.estimatedTotal(pageWith(dataAt(dataPath, records))),
        ]).toStrictEqual([undefined, undefined]);
      },
    );

    it.prop(
      "is undefined for a list, a single object, an empty page and a pageInfo without records",
      [DataPath, Item, Count],
      ([dataPath, item, totalCount]) => {
        const reader = connectionReader(dataPath);

        expect(
          [
            [item],
            { ...item, totalCount },
            null,
            { pageInfo: { hasNextPage: false }, totalCount },
          ].map((value) => reader.estimatedTotal(pageWith(dataAt(dataPath, value)))),
        ).toStrictEqual([undefined, undefined, undefined, undefined]);
      },
    );
  });
});
