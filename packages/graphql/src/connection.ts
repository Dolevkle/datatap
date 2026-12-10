import type { JsonObject, JsonValue } from "@datatap/rest";
import { isJsonObject, readPath } from "@datatap/rest/internal";
import type { NextPage, Page, PageReader, Selection } from "@datatap/rest/internal";
import { Option, Schema } from "effect";

type Shape =
  | { readonly kind: "empty" }
  | { readonly kind: "list"; readonly items: ReadonlyArray<JsonValue> }
  | {
      readonly kind: "nodes";
      readonly items: ReadonlyArray<JsonValue>;
      readonly pageInfo: JsonValue | undefined;
    }
  | {
      readonly kind: "edges";
      readonly items: ReadonlyArray<JsonValue>;
      readonly pageInfo: JsonValue | undefined;
    }
  | { readonly kind: "unselected" }
  | { readonly kind: "single"; readonly object: JsonObject }
  | { readonly kind: "scalar" };

const DECLARES_AFTER = /\$after\b/;

const classify = (body: JsonValue, dataPath: string): Shape => {
  const value = readPath(body, `data.${dataPath}`);

  if (value === undefined || value === null) {
    return { kind: "empty" };
  }

  if (Array.isArray(value)) {
    return { kind: "list", items: value };
  }

  if (!isJsonObject(value)) {
    return { kind: "scalar" };
  }

  const { nodes, edges, pageInfo } = value;

  if (Array.isArray(nodes)) {
    return { kind: "nodes", items: nodes, pageInfo };
  }

  if (Array.isArray(edges)) {
    return { kind: "edges", items: edges, pageInfo };
  }

  return Object.hasOwn(value, "pageInfo")
    ? { kind: "unselected" }
    : { kind: "single", object: value };
};

const NO_VARIABLES: JsonObject = {};

const invalid = (message: string) => ({ kind: "invalid", message }) as const;

const moreBeneath = (value: JsonValue, path: string): string | undefined => {
  if (Array.isArray(value)) {
    return firstMore(value.entries(), (index) => `${path}[${index}]`);
  }

  if (!isJsonObject(value)) {
    return undefined;
  }

  const { pageInfo } = value;

  return isJsonObject(pageInfo) && pageInfo["hasNextPage"] === true
    ? path
    : firstMore(Object.entries(value), (key) => `${path}.${key}`);
};

const firstMore = <Key>(
  entries: Iterable<readonly [Key, JsonValue]>,
  pathAt: (key: Key) => string,
) => {
  for (const [key, inner] of entries) {
    const found = moreBeneath(inner, pathAt(key));

    if (found !== undefined) {
      return found;
    }
  }

  return undefined;
};

const unfetchedPage = (path: string) =>
  invalid(
    `${path} has more pages (its pageInfo.hasNextPage is true), but datatap does not fetch the further pages of a nested connection, so the rest of its records would be lost. Load it as its own resource with parent and parentVariables, or leave pageInfo out of the nested selection to keep only its first page on purpose.`,
  );

const recordsAt = (found: ReadonlyArray<readonly [JsonObject, string]>): Selection => {
  for (const [record, path] of found) {
    const nested = firstMore(Object.entries(record), (key) => `${path}.${key}`);

    if (nested !== undefined) {
      return unfetchedPage(nested);
    }
  }

  return { kind: "records", records: found.map(([record]) => record) };
};

const objectsOf = (
  items: ReadonlyArray<JsonValue>,
  label: string,
  skipNull: boolean,
  pathAt: (index: number) => string,
): Selection => {
  const found: Array<readonly [JsonObject, string]> = [];

  for (const [index, item] of items.entries()) {
    if (skipNull && item === null) {
      continue;
    }

    if (!isJsonObject(item)) {
      return invalid(`${label} contains items that are not JSON objects.`);
    }

    found.push([item, pathAt(index)]);
  }

  return recordsAt(found);
};

const nodesOfEdges = (edges: ReadonlyArray<JsonValue>, where: string): Selection => {
  const found: Array<readonly [JsonObject, string]> = [];

  for (const [index, edge] of edges.entries()) {
    if (edge === null) {
      continue;
    }

    const node = isJsonObject(edge) ? edge["node"] : undefined;

    if (node === null) {
      continue;
    }

    if (!isJsonObject(node)) {
      return invalid(
        `${where}.edges contains an edge without a node object. Select edges { node { ... } }.`,
      );
    }

    found.push([node, `${where}.edges[${index}].node`]);
  }

  return recordsAt(found);
};

const select = (shape: Shape, where: string): Selection => {
  switch (shape.kind) {
    case "empty": {
      return { kind: "records", records: [] };
    }
    case "list": {
      return objectsOf(shape.items, where, false, (index) => `${where}[${index}]`);
    }
    case "nodes": {
      return objectsOf(shape.items, `${where}.nodes`, true, (index) => `${where}.nodes[${index}]`);
    }
    case "edges": {
      return nodesOfEdges(shape.items, where);
    }
    case "unselected": {
      return invalid(
        `${where} has pageInfo but no records. Select nodes { ... } or edges { node { ... } } in the query.`,
      );
    }
    case "single": {
      return recordsAt([[shape.object, where]]);
    }
    case "scalar": {
      return invalid(`${where} is not an object or an array.`);
    }
  }
};

const TotalCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Counted = Schema.Union([
  Schema.Struct({ nodes: Schema.Array(Schema.Unknown), totalCount: TotalCount }),
  Schema.Struct({ edges: Schema.Array(Schema.Unknown), totalCount: TotalCount }),
]);

const totalOf = (body: JsonValue, dataPath: string) =>
  Option.getOrUndefined(
    Option.map(
      Schema.decodeUnknownOption(Counted)(readPath(body, `data.${dataPath}`)),
      ({ totalCount }) => totalCount,
    ),
  );

const DONE: NextPage = { kind: "done" };

const afterPage = (pageInfo: JsonValue | undefined, { request }: Page): NextPage => {
  if (!isJsonObject(pageInfo) || typeof pageInfo["hasNextPage"] !== "boolean") {
    return invalid(
      "The connection has no pageInfo with a boolean hasNextPage. Add pageInfo { hasNextPage endCursor } to the query.",
    );
  }

  if (!pageInfo["hasNextPage"]) {
    return DONE;
  }

  const after = pageInfo["endCursor"];

  if (typeof after !== "string" || after === "") {
    return invalid(
      "The connection has more pages but pageInfo has no endCursor. Add endCursor to pageInfo { hasNextPage endCursor }.",
    );
  }

  if (request.method !== "POST") {
    return invalid(
      `The connection has more pages but the endpoint redirected the POST to a ${request.method}, which cannot carry the query.`,
    );
  }

  const { query, variables } = request.body;

  if (typeof query !== "string" || !DECLARES_AFTER.test(query)) {
    return invalid(
      "The connection has more pages but the query does not declare $after. Declare ($after: String) and pass after: $after to the connection.",
    );
  }

  return {
    kind: "next",
    request: {
      ...request,
      body: {
        ...request.body,
        variables: { ...(isJsonObject(variables) ? variables : NO_VARIABLES), after },
      },
    },
  };
};

const next = (shape: Shape, page: Page): NextPage => {
  switch (shape.kind) {
    case "nodes":
    case "edges": {
      return afterPage(shape.pageInfo, page);
    }
    case "unselected": {
      return invalid("The connection has pageInfo but no nodes or edges to page through.");
    }
    case "empty":
    case "list":
    case "single":
    case "scalar": {
      return DONE;
    }
  }
};

export const connectionReader = (dataPath: string): PageReader => {
  const where = `data.${dataPath}`;

  return {
    first: (request) => request,
    select: (body) => select(classify(body, dataPath), where),
    next: (page) => next(classify(page.body, dataPath), page),
    estimatedTotal: (page) => totalOf(page.body, dataPath),
  };
};
