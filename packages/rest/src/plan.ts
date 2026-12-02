import { placeholdersOf } from "./parent.ts";
import type { EndpointOptions, RestResourceOptions } from "./types.ts";

export interface ParentLink {
  readonly plan: ResourcePlan;
  readonly include: ReadonlyArray<string>;
}

export interface ResourcePlan {
  readonly resource: RestResourceOptions;
  readonly endpoint: EndpointOptions;
  readonly parent: ParentLink | undefined;
}

const endpointOf = (resource: RestResourceOptions): EndpointOptions => {
  if (resource.endpoint === undefined) {
    return { path: resource.name };
  }

  return typeof resource.endpoint === "string" ? { path: resource.endpoint } : resource.endpoint;
};

export const planResources = (
  resources: ReadonlyArray<RestResourceOptions>,
): ReadonlyArray<ResourcePlan> => {
  const byName = new Map(resources.map((resource) => [resource.name, resource]));

  const planOf = (resource: RestResourceOptions, chain: ReadonlyArray<string>): ResourcePlan => {
    const endpoint = endpointOf(resource);
    const placeholders = placeholdersOf(endpoint.path);
    const { parent } = resource;

    if (parent === undefined) {
      if (placeholders.length > 0) {
        throw new TypeError(
          `Resource "${resource.name}" uses {${placeholders.join("}, {")}} in its endpoint path but has no parent. Add parent: { resource } or remove the placeholder.`,
        );
      }

      return { resource, endpoint, parent: undefined };
    }

    const owner = byName.get(parent.resource);

    if (owner === undefined) {
      throw new TypeError(
        `Resource "${resource.name}" names the parent "${parent.resource}", which is not a resource of this API.`,
      );
    }

    const path = [...chain, resource.name];

    if (path.includes(owner.name)) {
      throw new TypeError(
        `Resource parents form a cycle: ${[...path.slice(path.indexOf(owner.name)), owner.name].map((name) => `"${name}"`).join(" -> ")}.`,
      );
    }

    if (placeholders.length === 0) {
      throw new TypeError(
        `Resource "${resource.name}" has the parent "${parent.resource}" but its endpoint path "${endpoint.path}" has no {field} placeholder, so every parent record would fetch the same URL.`,
      );
    }

    return {
      resource,
      endpoint,
      parent: { plan: planOf(owner, path), include: parent.include ?? [] },
    };
  };

  return resources.map((resource) => planOf(resource, []));
};
