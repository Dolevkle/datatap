import { describe, expect, it } from "vite-plus/test";

import type { Row } from "../destination.ts";
import { memory } from "../memory.ts";
import { datatap } from "../datatap.ts";
import { RunError } from "../run-error.ts";
import { resource } from "../resource.ts";

const storedValues = (rows: ReadonlyArray<Row>) =>
  rows.flatMap(({ _datatap_load_id: _loadId, ...row }) =>
    Object.values(row)
      .filter((value) => value !== null)
      .map(String),
  );

const outcomeTag = (error: unknown) => (error instanceof RunError ? "RunError" : String(error));

const loadOne = async (record: Readonly<Record<string, string | number>>) => {
  const destination = memory();
  const tap = datatap({ destination });
  const people = resource("people", { load: () => [record] });

  return tap
    .run(people)
    .then(
      () =>
        storedValues(destination.rows("people")).toSorted((left, right) =>
          left.localeCompare(right),
        ),
      outcomeTag,
    );
};

describe("column name collisions", () => {
  it("does not silently drop a field whose name differs only in case style", async () => {
    expect([["1", "2"], "RunError"]).toContainEqual(await loadOne({ fooBar: 1, foo_bar: 2 }));
  });

  it("does not silently drop fields whose names are non-ASCII", async () => {
    expect([["Ada", "Lovelace"], "RunError"]).toContainEqual(
      await loadOne({ имя: "Ada", фамилия: "Lovelace" }),
    );
  });

  it("does not silently drop fields whose names differ only in accents", async () => {
    expect([["1", "2"], "RunError"]).toContainEqual(await loadOne({ café: 1, cafè: 2 }));
  });
});

describe("merge after the primary key changes", () => {
  it("upserts by the declared composite key, or refuses, after primaryKey gains a column", async () => {
    const destination = memory();
    const tap = datatap({ destination });
    const byId = resource("members", {
      write: "merge",
      primaryKey: "id",
      load: () => [{ id: 1, org: "a", role: "admin" }],
    });
    const byIdAndOrg = resource("members", {
      write: "merge",
      primaryKey: ["id", "org"],
      load: () => [{ id: 1, org: "b", role: "viewer" }],
    });

    await tap.run(byId);
    const outcome = await tap.run(byIdAndOrg).then(
      () =>
        destination
          .rows("members")
          .map(({ id, org }) => `${String(id)}/${String(org)}`)
          .toSorted(),
      outcomeTag,
    );

    expect([["1/a", "1/b"], "RunError"]).toContainEqual(outcome);
  });
});
