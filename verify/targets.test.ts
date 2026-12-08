import { beforeAll, describe, expect, it } from "@effect/vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isString, read } from "./read.ts";

const ROOT = join(import.meta.dirname, "..");

const listedInCi = (field: string) =>
  readdirSync(join(ROOT, "packages"))
    .flatMap((dir) => {
      const path = join(ROOT, "packages", dir, "ci.json");
      const manifest: unknown = existsSync(path)
        ? JSON.parse(readFileSync(path, "utf8"))
        : undefined;

      return (read(Array.isArray, manifest, field) ?? []).filter(isString);
    })
    .sort();

describe("verify targets", () => {
  let runs: ReadonlyArray<{ readonly name: string; readonly service: string }> = [];

  beforeAll(() => {
    runs = execFileSync(process.execPath, [join(ROOT, "verify/pipeline.ts"), "targets"], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((row) => {
        const [name = "", service = ""] = row.split("|");

        return { name, service };
      });
  });

  it("are the runs that the package ci.json files tell CI to start", () => {
    expect(
      {
        verifyTargets: runs.flatMap(({ name, service }) => (service === "" ? [name] : [])).sort(),
        verifyServiceTargets: runs
          .flatMap(({ name, service }) => (service === "" ? [] : [name]))
          .sort(),
      },
      "List each run of verify/targets/*.ts in one packages/<name>/ci.json: under verifyTargets, or under verifyServiceTargets when it starts a service.",
    ).toStrictEqual({
      verifyTargets: listedInCi("verifyTargets"),
      verifyServiceTargets: listedInCi("verifyServiceTargets"),
    });
  });
});
