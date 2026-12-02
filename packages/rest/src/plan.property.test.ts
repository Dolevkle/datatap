import type { Source } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { restApi } from "./rest-api.ts";
import type { RestResourceOptions } from "./types.ts";

const Pick = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99 }));

const Picks = Schema.Array(Pick).check(Schema.isBetweenLength(1, 8));

const Field = Schema.String.check(Schema.isPattern(/^[a-z]{1,5}(\.[a-z]{1,5})?$/));

const Literal = Schema.String.check(Schema.isPattern(/^[a-z]{1,6}(\/[a-z]{1,6}){0,2}$/));

const nameOf = (index: number) => `r${index}`;

const forestOf = (picks: ReadonlyArray<number>) =>
  picks.map((pick, index) => {
    const parent = pick % (index + 1);

    return parent === index ? undefined : parent;
  });

const rootOf = (parents: ReadonlyArray<number | undefined>, start: number) => {
  let current = start;

  for (let parent = parents[current]; parent !== undefined; parent = parents[current]) {
    current = parent;
  }

  return current;
};

const resourcesOf = (
  parents: ReadonlyArray<number | string | undefined>,
  field: string,
): ReadonlyArray<RestResourceOptions> =>
  parents.map((parent, index) =>
    parent === undefined
      ? { name: nameOf(index) }
      : {
          name: nameOf(index),
          parent: { resource: typeof parent === "number" ? nameOf(parent) : parent },
          endpoint: `${nameOf(index)}/{${field}}`,
        },
  );

const rotate = <T>(items: ReadonlyArray<T>, by: number) => {
  const offset = by % items.length;

  return [...items.slice(offset), ...items.slice(0, offset)];
};

const cycleMembersIn = (attempt: () => Source) => {
  try {
    attempt();
  } catch (error) {
    return error instanceof TypeError && error.message.includes("cycle")
      ? [...error.message.matchAll(/"(r\d+)"/g)].map(([, name = ""]) => name)
      : [`unexpected: ${String(error)}`];
  }

  return ["no error"];
};

const build = (resources: ReadonlyArray<RestResourceOptions>) =>
  restApi({ name: "api", client: { baseUrl: "https://api.example.com" }, resources });

describe("restApi resource graph", () => {
  it.prop(
    "accepts every forest of parents, whatever the order of the resources",
    [Picks, Pick, Field],
    ([picks, shift, field]) => {
      const resources = rotate(resourcesOf(forestOf(picks), field), shift);
      const source = build(resources);

      expect(source.resources.map((resource) => resource.name)).toStrictEqual(
        resources.map((resource) => resource.name),
      );
    },
    { arbitrary: { runs: 200 } },
  );

  it.prop(
    "rejects a parent cycle, including a resource that is its own parent",
    [Picks, Pick, Pick, Field],
    ([picks, member, shift, field]) => {
      const parents = forestOf(picks);
      const start = member % parents.length;
      const root = rootOf(parents, start);
      const cyclic = parents.map((parent, index) => (index === root ? start : parent));

      const members = new Set<string>();

      for (let current = start; !members.has(nameOf(current)); current = cyclic[current] ?? 0) {
        members.add(nameOf(current));
      }

      const named = new Set(cycleMembersIn(() => build(rotate(resourcesOf(cyclic, field), shift))));

      expect(named).toStrictEqual(members);
    },
    { arbitrary: { runs: 200 } },
  );

  it.prop(
    "rejects a parent that is not a resource of the API and names it",
    [Picks, Pick, Field, Field],
    ([picks, member, field, missing]) => {
      const parents: ReadonlyArray<number | string | undefined> = forestOf(picks);
      const victim = member % parents.length;
      const unknown = `missing-${missing}`;
      const broken = parents.map((parent, index) => (index === victim ? unknown : parent));

      expect(() => build(resourcesOf(broken, field))).toThrow(
        expect.objectContaining({
          name: "TypeError",
          message: expect.stringContaining(`"${unknown}"`),
        }),
      );
    },
    { arbitrary: { runs: 200 } },
  );

  it.prop(
    "rejects a placeholder in a resource with no parent",
    [Literal, Field, Literal],
    ([before, field, after]) => {
      expect(() => build([{ name: "orphan", endpoint: `${before}/{${field}}/${after}` }])).toThrow(
        expect.objectContaining({
          name: "TypeError",
          message: expect.stringContaining(`{${field}}`),
        }),
      );
    },
    { arbitrary: { runs: 100 } },
  );

  it.prop(
    "rejects a parent whose child path has no placeholder",
    [Literal],
    ([path]) => {
      expect(() =>
        build([
          { name: "parent" },
          { name: "child", parent: { resource: "parent" }, endpoint: path },
        ]),
      ).toThrow(
        expect.objectContaining({
          name: "TypeError",
          message: expect.stringContaining("no {field} placeholder"),
        }),
      );
    },
    { arbitrary: { runs: 100 } },
  );
});
