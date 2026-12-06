import { resource as coreResource } from "@datatap/core";
import type { CursorValue, FieldPath, Resource, Writes } from "@datatap/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Effect, Exit, Option, Predicate, Ref, Schema, Stream } from "effect";

import type { Auth } from "./auth.ts";
import { fetchProblem, redacted, RestClient } from "./client.ts";
import { ResponseError } from "./errors.ts";
import { isJsonObject } from "./json.ts";
import type { JsonObject, RestRecord } from "./json.ts";
import { loadPages } from "./load.ts";
import type { Paginate, Paginator } from "./pagination.ts";
import { placeholdersOf } from "./parent.ts";
import { planOf, registerPlan } from "./plan.ts";
import type { ParentLink, ResourcePlan } from "./plan.ts";
import { makeTokenCache } from "./token-cache.ts";
import type {
  ItemOf,
  RestOptions,
  RestResource,
  RestResourceOptions,
  RestSource,
} from "./types.ts";

interface AnyResourceOptions {
  readonly path?: string | undefined;
  readonly parent?: RestResource | undefined;
  readonly include?: ReadonlyArray<string> | undefined;
  readonly params?: Readonly<Record<string, string | number | boolean>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly dataPath?: string | undefined;
  readonly method?: string | undefined;
  readonly body?: unknown;
  readonly paginate?: Paginate | undefined;
  readonly schema?: StandardSchemaV1<unknown, object> | undefined;
  readonly filter?: ((record: RestRecord) => boolean) | undefined;
  readonly table?: string | undefined;
  readonly cursor?:
    | {
        readonly field: string;
        readonly param: string;
        readonly start?: CursorValue | undefined;
        readonly toParam?: ((value: CursorValue) => string) | undefined;
      }
    | undefined;
  readonly write?: "append" | "replace" | "merge" | undefined;
  readonly primaryKey?: string | ReadonlyArray<string> | undefined;
}

const requirePositive = (label: string, value: number | undefined) => {
  if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
    throw new TypeError(`${label} must be a positive number, got ${String(value)}.`);
  }
};

const requireNonNegative = (label: string, value: number | undefined) => {
  if (value !== undefined && !(Number.isFinite(value) && value >= 0)) {
    throw new TypeError(`${label} must be zero or more, got ${String(value)}.`);
  }
};

const requireInteger = (label: string, value: number | undefined, minimum: 0 | 1) => {
  if (value !== undefined && !(Number.isSafeInteger(value) && value >= minimum)) {
    throw new TypeError(`${label} must be an integer of ${minimum} or more, got ${String(value)}.`);
  }
};

const CREDENTIAL_MODES: ReadonlySet<string> = new Set(["basic", "body"]);

const RESERVED_TOKEN_FIELDS = new Set(["grant_type", "scope", "client_id", "client_secret"]);

const requireNonEmpty = (label: string, value: string) => {
  if (!(Predicate.isString(value) && value.length > 0)) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
};

const validateAuth = (auth: Auth | undefined) => {
  if (auth?.type !== "oauth2-client-credentials") {
    return;
  }

  if (!URL.canParse(auth.tokenUrl)) {
    throw new TypeError(`auth.tokenUrl must be an absolute URL, got "${auth.tokenUrl}".`);
  }

  const tokenUrl = new URL(auth.tokenUrl);
  const problem = fetchProblem(tokenUrl);

  if (problem !== undefined) {
    throw new TypeError(`auth.tokenUrl ${problem}: ${redacted(tokenUrl)}`);
  }

  requireNonEmpty("auth.clientId", auth.clientId);
  requireNonEmpty("auth.clientSecret", auth.clientSecret);

  if (auth.credentials !== undefined && !CREDENTIAL_MODES.has(auth.credentials)) {
    throw new TypeError(
      `auth.credentials must be "basic" or "body", got ${JSON.stringify(auth.credentials)}.`,
    );
  }

  const reserved = Object.keys(auth.params ?? {}).find((name) => RESERVED_TOKEN_FIELDS.has(name));

  if (reserved !== undefined) {
    throw new TypeError(
      `auth.params must not set "${reserved}", which datatap sets from the other auth options.`,
    );
  }
};

const validateOptions = (options: RestOptions) => {
  if (!URL.canParse(options.baseUrl)) {
    throw new TypeError(`baseUrl must be an absolute URL, got "${options.baseUrl}".`);
  }

  const problem = fetchProblem(new URL(options.baseUrl));

  if (problem !== undefined) {
    throw new TypeError(`baseUrl ${problem}: ${redacted(new URL(options.baseUrl))}`);
  }

  validateAuth(options.auth);
  requireInteger("concurrency", options.concurrency, 1);
  requirePositive("requestsPerSecond", options.requestsPerSecond);
  requireInteger("retry.maxRetries", options.retry?.maxRetries, 0);
  requireNonNegative("retry.baseDelayMs", options.retry?.baseDelayMs);
  requireNonNegative("retry.maxDelayMs", options.retry?.maxDelayMs);
};

const describeIssue = ({ message, path = [] }: StandardSchemaV1.Issue) => {
  const where = path
    .map((segment) => String(Predicate.isObject(segment) ? segment.key : segment))
    .join(".");

  return where === "" ? message : `${where}: ${message}`;
};

const validatorFor = (name: string, schema: StandardSchemaV1<unknown, object>) =>
  Effect.fnUntraced(function* (records: ReadonlyArray<JsonObject>, url: URL) {
    const mismatch = (detail: string, cause: unknown) =>
      new ResponseError({
        url: url.href,
        message: `Resource "${name}" got a record from ${url.href} that does not match its schema: ${detail}`,
        cause,
      });
    const checked = yield* Effect.tryPromise({
      try: () =>
        Promise.all(
          records.map(async (record) => ({
            record,
            result: await schema["~standard"].validate(record),
          })),
        ),
      catch: (cause) => mismatch(cause instanceof Error ? cause.message : String(cause), cause),
    });
    const values: Array<RestRecord> = [];

    for (const { record, result } of checked) {
      if (result.issues !== undefined) {
        return yield* mismatch(result.issues.map(describeIssue).join("; "), {
          record,
          issues: result.issues,
        });
      }

      values.push(result.value);
    }

    return values;
  });

const toPaginator = (paginate: Paginate): Paginator =>
  typeof paginate === "string" ? { type: paginate } : paginate;

const parentLinkOf = (
  name: string,
  path: string,
  options: AnyResourceOptions,
): ParentLink | undefined => {
  const placeholders = placeholdersOf(path);
  const include = options.include ?? [];

  if (options.parent === undefined) {
    if (placeholders.length > 0) {
      throw new TypeError(
        `Resource "${name}" uses {${placeholders.join("}, {")}} in its path but has no parent. Add a parent resource or remove the placeholder.`,
      );
    }

    if (include.length > 0) {
      throw new TypeError(`Resource "${name}" includes parent fields but has no parent.`);
    }

    return undefined;
  }

  const plan = planOf(options.parent);

  if (plan === undefined) {
    throw new TypeError(
      `Resource "${name}" has a parent that rest().resource() did not create. Pass a resource from rest().resource() as the parent.`,
    );
  }

  if (placeholders.length === 0) {
    throw new TypeError(
      `Resource "${name}" has the parent "${plan.name}" but its path "${path}" has no {field} placeholder, so every parent record would fetch the same URL.`,
    );
  }

  return { plan, include };
};

const JsonText = Schema.fromJsonString(Schema.Json);

const postBodyOf = (name: string, { method, body }: AnyResourceOptions): JsonObject | undefined => {
  if (method !== undefined && method !== "GET" && method !== "POST") {
    throw new TypeError(
      `Resource "${name}" has method ${JSON.stringify(method)}, but only "GET" and "POST" are supported.`,
    );
  }

  if (method !== "POST") {
    if (body !== undefined) {
      throw new TypeError(`Resource "${name}" has a body but its method is not "POST".`);
    }

    return undefined;
  }

  if (body === undefined) {
    return {};
  }

  const encoded = Schema.encodeUnknownExit(JsonText)(body);
  const snapshot = Exit.isSuccess(encoded)
    ? Schema.decodeOption(JsonText)(encoded.value)
    : Option.none();

  if (Option.isNone(snapshot) || !isJsonObject(snapshot.value)) {
    throw new TypeError(`Resource "${name}" has a body that is not a plain object of JSON values.`);
  }

  return snapshot.value;
};

const writesOf = ({ write, primaryKey }: AnyResourceOptions): Writes =>
  write === "merge" ? { write, primaryKey: primaryKey ?? [] } : { write, primaryKey };

export const rest = (options: RestOptions): RestSource => {
  validateOptions(options);

  const client = RestClient.layer(options, Ref.makeUnsafe(0), makeTokenCache());

  function resource<
    const Name extends string,
    const Path extends string = Name,
    Item extends object = JsonObject,
    Parent extends RestResource | undefined = undefined,
    const Include extends ReadonlyArray<FieldPath<ItemOf<Parent>>> = [],
  >(
    name: Name,
    resourceOptions?: RestResourceOptions<Path, Item, Parent, Include>,
  ): RestResource<Name, Item>;
  function resource(name: string, resourceOptions: AnyResourceOptions = {}): Resource {
    const path = resourceOptions.path ?? name;
    const { cursor, schema } = resourceOptions;
    const plan: ResourcePlan = {
      name,
      baseUrl: options.baseUrl,
      path,
      params: resourceOptions.params ?? {},
      headers: { ...options.headers, ...resourceOptions.headers },
      dataPath: resourceOptions.dataPath,
      postBody: postBodyOf(name, resourceOptions),
      paginator: toPaginator(resourceOptions.paginate ?? options.paginate ?? "auto"),
      cursor: cursor === undefined ? undefined : { param: cursor.param, toParam: cursor.toParam },
      validate: schema === undefined ? undefined : validatorFor(name, schema),
      keep: resourceOptions.filter,
      parent: parentLinkOf(name, path, resourceOptions),
      credentialParam:
        options.auth?.type === "api-key" && options.auth.location === "query"
          ? options.auth.name
          : undefined,
      concurrency: options.concurrency ?? 1,
      client,
    };
    const created = coreResource(name, {
      ...writesOf(resourceOptions),
      table: resourceOptions.table,
      cursor: cursor === undefined ? undefined : { field: cursor.field, start: cursor.start },
      load: (context) => Stream.toAsyncIterable(loadPages(plan, context)),
    });

    registerPlan(created, plan);

    return created;
  }

  return { resource };
};
