import { position } from "@datatap/core";
import { Effect, Schema } from "effect";

import { fetchProblem } from "./client.ts";
import { ResponseError } from "./errors.ts";
import type { PageRequest } from "./request.ts";

const POSITION_VERSION = 1;

const RequestMethod = Schema.Literals(["GET", "POST"]);

const StoredPosition = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      version: Schema.Literal(POSITION_VERSION),
      resource: Schema.String,
      resourceMethod: RequestMethod,
      method: Schema.Literal("GET"),
      url: Schema.String,
    }),
    Schema.Struct({
      version: Schema.Literal(POSITION_VERSION),
      resource: Schema.String,
      resourceMethod: RequestMethod,
      method: Schema.Literal("POST"),
      url: Schema.String,
      body: Schema.Record(Schema.String, Schema.Json),
    }),
  ]),
);

const withoutCredential = (url: URL, credentialParam: string | undefined) => {
  if (credentialParam === undefined || !url.searchParams.has(credentialParam)) {
    return url.href;
  }

  const stripped = new URL(url);

  stripped.searchParams.delete(credentialParam);

  return stripped.href;
};

export const positionOfNext = (
  resource: string,
  resourceMethod: PageRequest["method"],
  request: PageRequest,
  credentialParam: string | undefined,
) => {
  const url = withoutCredential(request.url, credentialParam);

  return position(
    Schema.encodeSync(StoredPosition)(
      request.method === "POST"
        ? {
            version: POSITION_VERSION,
            resource,
            resourceMethod,
            method: "POST",
            url,
            body: request.body,
          }
        : { version: POSITION_VERSION, resource, resourceMethod, method: "GET", url },
    ),
  );
};

export const requestAt = Effect.fnUntraced(function* (
  resource: { readonly name: string; readonly baseUrl: string },
  method: PageRequest["method"],
  stored: string,
) {
  const refuse = (detail: string) =>
    new ResponseError({
      url: resource.baseUrl,
      message: `Resource "${resource.name}" cannot resume from its stored position: ${detail}. Run with restart: true to start again from the last completed cursor.`,
      cause: stored,
    });

  const decoded = yield* Schema.decodeEffect(StoredPosition)(stored).pipe(
    Effect.mapError(() => refuse("it is not a position that datatap/rest wrote")),
  );

  if (decoded.resource !== resource.name) {
    return yield* refuse(
      `it was written by resource "${decoded.resource}", not "${resource.name}"`,
    );
  }

  if (decoded.resourceMethod !== method) {
    return yield* refuse(
      `it was written for ${decoded.resourceMethod} requests but the resource sends ${method} requests`,
    );
  }

  if (method === "GET" && decoded.method !== "GET") {
    return yield* refuse(
      `it is a ${decoded.method} request but the resource sends ${method} requests`,
    );
  }

  if (!URL.canParse(decoded.url)) {
    return yield* refuse(`"${decoded.url}" is not a valid URL`);
  }

  const url = new URL(decoded.url);
  const problem = fetchProblem(url);

  if (problem !== undefined) {
    return yield* refuse(`its URL ${problem}`);
  }

  if (decoded.method === "POST" && url.origin !== new URL(resource.baseUrl).origin) {
    return yield* refuse(
      `its URL points to another origin (${url.origin}), so datatap will not send a POST body there`,
    );
  }

  const request: PageRequest =
    decoded.method === "POST"
      ? { method: "POST", url, body: decoded.body }
      : { method: "GET", url };

  return request;
});
