import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { planSelection, readChangedFiles } from "./affected.ts";

const ROOT = join(import.meta.dirname, "..");

const ALL_PACKAGES = [
  "clickhouse",
  "core",
  "datatap",
  "duckdb",
  "filesystem",
  "postgres",
  "rest",
  "sql",
  "sqlite",
] as const;

const NonPrEvent = Schema.Literals(["push", "merge_group", "workflow_dispatch"]);
const PackageDir = Schema.Literals([...ALL_PACKAGES]);
const SafeDocFile = Schema.Literals([
  "README.md",
  "LICENSE",
  "CLAUDE.md",
  "AGENTS.md",
  "docs/architecture.md",
  ".changeset/some-change.md",
  "assets/logo.svg",
  "examples/sqlite.ts",
]);
const RootOrSharedFile = Schema.Literals([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "vite.config.ts",
  "tsconfig.base.json",
  "knip.json",
  ".node-version",
  ".github/workflows/ci.yml",
  "testing/src/index.ts",
  "verify/pipeline.ts",
  "scripts/verify-all.sh",
  "unknown-top-level.ts",
]);
const FileLeaf = Schema.Literals(["src/index.ts", "src/extra.ts", "package.json"]);

const allPlannedPackages = (plan: ReturnType<typeof planSelection>) =>
  new Set([...plan.corePackages, ...plan.sqlPackages, ...plan.fsPackages]);

const allPlannedVerifyTargets = (plan: ReturnType<typeof planSelection>) =>
  new Set([
    ...plan.verifyTargets.map((entry) => entry.target),
    ...plan.verifyServices.filter((service) => service.run).map((service) => service.target),
  ]);

const workspaceWith = (root: string, ci: string | undefined) => {
  const dir = join(root, "packages/extra");

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@datatap/extra" }));

  if (ci !== undefined) {
    writeFileSync(join(dir, "ci.json"), ci);
  }
};

const Shard = Schema.Literals(["core", "sql", "fs"]);
const TargetName = Schema.String.check(Schema.isPattern(/^[a-z]{2,10}$/));

describe("affected selection planner", () => {
  it.prop(
    "always selects the full 3-Node suite for non-PR events regardless of changed files",
    [NonPrEvent, Schema.Array(SafeDocFile).check(Schema.isMaxLength(4))],
    ([event, files]) => {
      const plan = planSelection({ event, changedFiles: files, root: ROOT });

      expect(plan.full).toBe(true);
      expect(plan.nodeMatrix).toStrictEqual(["22", "24", "26"]);
      expect(plan.build).toBe(true);
      expect(plan.formal).toBe(true);
      expect(plan.verifyServices).toStrictEqual([
        { target: "clickhouse", run: true },
        { target: "s3", run: true },
        { target: "postgres", run: true },
      ]);
      expect(plan.verifyTargets).toHaveLength(4);
      expect(allPlannedPackages(plan).size).toBe(9);
    },
  );

  it.prop(
    "includes every changed package, its transitive dependents, and is monotonic under added files",
    [
      Schema.Array(PackageDir).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
      PackageDir,
      FileLeaf,
    ],
    ([packages, extraPkg, leaf]) => {
      const baseFiles = packages.map((pkg) => `packages/${pkg}/${leaf}`);
      const basePlan = planSelection({
        event: "pull_request",
        changedFiles: baseFiles,
        root: ROOT,
      });
      const grownPlan = planSelection({
        event: "pull_request",
        changedFiles: [...baseFiles, `packages/${extraPkg}/${leaf}`],
        root: ROOT,
      });
      const baseSet = allPlannedPackages(basePlan);
      const grownSet = allPlannedPackages(grownPlan);
      const baseVerify = allPlannedVerifyTargets(basePlan);
      const grownVerify = allPlannedVerifyTargets(grownPlan);

      expect(packages.every((pkg) => baseSet.has(pkg))).toBe(true);
      expect(baseSet.has("datatap")).toBe(true);
      expect(basePlan.build).toBe(true);
      expect(
        !packages.includes("sql") ||
          (["sqlite", "postgres", "duckdb"] as const).every((dep) => baseSet.has(dep)),
      ).toBe(true);
      expect(!packages.includes("core") || (baseSet.size === 9 && baseVerify.size === 7)).toBe(
        true,
      );
      expect([...baseSet].every((pkg) => grownSet.has(pkg))).toBe(true);
      expect([...baseVerify].every((target) => grownVerify.has(target))).toBe(true);
      expect(!basePlan.formal || grownPlan.formal).toBe(true);
    },
  );

  it.prop("runs all 7 verify destinations when packages/datatap changes", [FileLeaf], ([leaf]) => {
    const plan = planSelection({
      event: "pull_request",
      changedFiles: [`packages/datatap/${leaf}`],
      root: ROOT,
    });

    expect(plan.full).toBe(false);
    expect(allPlannedVerifyTargets(plan)).toStrictEqual(
      new Set([
        "sqlite",
        "duckdb",
        "filesystem",
        "filesystem-parquet",
        "postgres",
        "s3",
        "clickhouse",
      ]),
    );
  });

  it.prop(
    "selects the sqlite, duckdb and postgres verify runs, which host the SQL source journeys, for the SQL kit and each source, reader and connection file",
    [
      Schema.Literals([
        "packages/sql/src/page.ts",
        "packages/sql/src/source.ts",
        "packages/sql/src/reader.ts",
        "packages/sqlite/src/source.ts",
        "packages/sqlite/src/reader.ts",
        "packages/sqlite/src/connection.ts",
        "packages/postgres/src/source.ts",
        "packages/postgres/src/reader.ts",
        "packages/postgres/src/connection.ts",
        "packages/duckdb/src/source.ts",
        "packages/duckdb/src/reader.ts",
        "packages/duckdb/src/connection.ts",
      ]),
    ],
    ([file]) => {
      const plan = planSelection({ event: "pull_request", changedFiles: [file], root: ROOT });
      const targets = allPlannedVerifyTargets(plan);

      expect(plan.full).toBe(false);
      expect(["sqlite", "duckdb", "postgres"].every((target) => targets.has(target))).toBe(true);
    },
  );

  it.prop(
    "fails closed to the full suite whenever any root, shared, or unlisted path changes",
    [RootOrSharedFile, Schema.Array(SafeDocFile).check(Schema.isMaxLength(3))],
    ([sharedFile, docs]) => {
      const plan = planSelection({
        event: "pull_request",
        changedFiles: [...docs, sharedFile],
        root: ROOT,
      });

      expect(plan.full).toBe(true);
      expect(allPlannedPackages(plan).size).toBe(9);
      expect(allPlannedVerifyTargets(plan).size).toBe(7);
      expect(plan.formal).toBe(true);
      expect(plan.build).toBe(true);
    },
  );

  it.prop(
    "skips tests, verify, build, and formal for docs-only PRs",
    [Schema.Array(SafeDocFile).check(Schema.isMinLength(1), Schema.isMaxLength(5))],
    ([docs]) => {
      const plan = planSelection({
        event: "pull_request",
        changedFiles: docs,
        root: ROOT,
      });

      expect(plan.full).toBe(false);
      expect(allPlannedPackages(plan).size).toBe(0);
      expect(allPlannedVerifyTargets(plan).size).toBe(0);
      expect(plan.build).toBe(false);
      expect(plan.formal).toBe(false);
    },
  );
});

describe("a package's ci.json", () => {
  it.prop(
    "puts a new package in its shard and plans its verify targets with no edit to the planner",
    [Shard, TargetName, TargetName],
    ([shard, target, service]) => {
      const root = mkdtempSync(join(tmpdir(), "datatap-ci-json-"));

      try {
        workspaceWith(
          root,
          JSON.stringify({ shard, verifyTargets: [target], verifyServiceTargets: [service] }),
        );
        const plan = planSelection({
          event: "pull_request",
          changedFiles: ["packages/extra/src/index.ts"],
          root,
        });

        expect({
          core: plan.corePackages,
          sql: plan.sqlPackages,
          fs: plan.fsPackages,
        }).toStrictEqual({ core: [], sql: [], fs: [], [shard]: ["extra"] });
        expect(plan.verifyTargets).toStrictEqual([{ target, args: `--destination ${target}` }]);
        expect(plan.verifyServices).toStrictEqual([{ target: service, run: true }]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.prop(
    "is required, and a package without a known shard fails with the file to add",
    [Schema.Literals(["", "{}", '{ "shard": "unknown" }'])],
    ([ci]) => {
      const root = mkdtempSync(join(tmpdir(), "datatap-ci-json-"));

      try {
        workspaceWith(root, ci === "" ? undefined : ci);

        expect(() => planSelection({ event: "push", changedFiles: null, root })).toThrow(
          'Add packages/extra/ci.json with a "shard" of "core", "sql", "fs".',
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("git rename detection with --no-renames", () => {
  const repo = mkdtempSync(join(tmpdir(), "datatap-rename-test-"));
  const commits = new Map<string, readonly [string, string]>();

  beforeAll(() => {
    const git = (args: ReadonlyArray<string>) =>
      execFileSync("git", [...args], { cwd: repo, encoding: "utf8" }).trim();

    git(["init"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    mkdirSync(join(repo, "examples"), { recursive: true });
    writeFileSync(join(repo, "README.md"), "seed\n");
    git(["add", "."]);
    git(["commit", "-m", "seed"]);

    for (const pkg of ALL_PACKAGES) {
      const sourceDir = join(repo, "packages", pkg, "src");
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(join(sourceDir, `${pkg}-moved.ts`), `export const ${pkg} = 1;\n`);
      git(["add", "."]);
      git(["commit", "-m", `add ${pkg}`]);
      const base = git(["rev-parse", "HEAD"]);

      renameSync(join(sourceDir, `${pkg}-moved.ts`), join(repo, "examples", `${pkg}-moved.ts`));
      git(["add", "-A"]);
      git(["commit", "-m", `move ${pkg}`]);
      const head = git(["rev-parse", "HEAD"]);

      commits.set(pkg, [base, head]);
    }
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it.prop(
    "preserves the source package path when a file is renamed into examples/",
    [PackageDir],
    ([pkg]) => {
      const pair = commits.get(pkg);
      const changed = pair === undefined ? null : readChangedFiles(pair[0], pair[1], repo);
      const plan = planSelection({ event: "pull_request", changedFiles: changed, root: ROOT });

      expect(changed).toContain(`packages/${pkg}/src/${pkg}-moved.ts`);
      expect(allPlannedPackages(plan).has(pkg)).toBe(true);
    },
  );
});
