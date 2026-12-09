import type { JsonObject, JsonValue } from "@datatap/rest";
import { isJsonObject, readPath } from "@datatap/rest/internal";
import type { NextPage, Page, PageReader, Selection } from "@datatap/rest/internal";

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

const objectsOf = (items: ReadonlyArray<JsonValue>, where: string): Selection =>
  items.every(isJsonObject)
    ? { kind: "records", records: items }
    : invalid(`${where} contains items that are not JSON objects.`);

const nodesOfEdges = (edges: ReadonlyArray<JsonValue>, where: string): Selection => {
  const records: Array<JsonObject> = [];

  for (const edge of edges) {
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

    records.push(node);
  }

  return { kind: "records", records };
};

const select = (shape: Shape, where: string): Selection => {
  switch (shape.kind) {
    case "empty": {
      return { kind: "records", records: [] };
    }
    case "list": {
      return objectsOf(shape.items, where);
    }
    case "nodes": {
      return objectsOf(
        shape.items.filter((item) => item !== null),
        `${where}.nodes`,
      );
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
      return { kind: "records", records: [shape.object] };
    }
    case "scalar": {
      return invalid(`${where} is not an object or an array.`);
    }
  }
};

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
    estimatedTotal: () => undefined,
  };
};
