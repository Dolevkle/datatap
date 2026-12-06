import type { CursorValue, Resource } from "@datatap/core";
import type { Effect, Layer } from "effect";

import type { RestClient } from "./client.ts";
import type { ResponseError } from "./errors.ts";
import type { JsonObject, RestRecord } from "./json.ts";
import type { Paginator } from "./pagination.ts";
import type { WindowPlan } from "./window.ts";

export interface ParentLink {
  readonly plan: ResourcePlan;
  readonly include: ReadonlyArray<string>;
}

interface CursorParam {
  readonly param: string;
  readonly toParam: ((value: CursorValue) => string) | undefined;
}

export interface ResourcePlan {
  readonly name: string;
  readonly baseUrl: string;
  readonly path: string;
  readonly params: Readonly<Record<string, string | number | boolean>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly dataPath: string | undefined;
  readonly postBody: JsonObject | undefined;
  readonly paginator: Paginator;
  readonly cursor: CursorParam | undefined;
  readonly validate:
    | ((
        records: ReadonlyArray<JsonObject>,
        url: URL,
      ) => Effect.Effect<ReadonlyArray<RestRecord>, ResponseError>)
    | undefined;
  readonly keep: ((record: RestRecord) => boolean) | undefined;
  readonly parent: ParentLink | undefined;
  readonly credentialParam: string | undefined;
  readonly window: WindowPlan | undefined;
  readonly concurrency: number;
  readonly client: Layer.Layer<RestClient>;
}

const plans = new WeakMap<Resource, ResourcePlan>();

export const registerPlan = (resource: Resource, plan: ResourcePlan) => {
  plans.set(resource, plan);
};

export const planOf = (resource: Resource) => plans.get(resource);
