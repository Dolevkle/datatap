import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isBoolean, isObject, isString, read } from "./read.ts";

interface VerifyTarget {
  readonly target: string;
  readonly args: string;
}

interface VerifyService {
  readonly target: string;
  readonly run: boolean;
}

export interface SelectionPlan {
  readonly full: boolean;
  readonly nodeMatrix: ReadonlyArray<string>;
  readonly corePackages: ReadonlyArray<string>;
  readonly sqlPackages: ReadonlyArray<string>;
  readonly fsPackages: ReadonlyArray<string>;
  readonly build: boolean;
  readonly formal: boolean;
  readonly verifyTargets: ReadonlyArray<VerifyTarget>;
  readonly verifyServices: ReadonlyArray<VerifyService>;
}

interface PackageCi {
  readonly dir: string;
  readonly shard: string;
  readonly runsEveryVerifyTarget: boolean;
  readonly formalPaths: ReadonlyArray<string> | undefined;
  readonly verifyTargets: ReadonlyArray<string>;
  readonly verifyServiceTargets: ReadonlyArray<string>;
}

const SHARDS: ReadonlyArray<string> = ["core", "sql", "fs"];
const SAFE_NON_CODE_FILES = new Set(["README.md", "LICENSE", "CLAUDE.md", "AGENTS.md"]);
const SAFE_NON_CODE_PREFIXES: ReadonlyArray<string> = [
  "docs/",
  ".changeset/",
  "assets/",
  "examples/",
];
const FORMAL_MODELS = "verify/formal/";

const isStrings = (candidate: unknown): candidate is ReadonlyArray<string> =>
  Array.isArray(candidate) && candidate.every(isString);

const readPackageCi = (packagesDir: string, dir: string): PackageCi => {
  const ciPath = join(packagesDir, dir, "ci.json");
  const manifest: unknown = existsSync(ciPath)
    ? JSON.parse(readFileSync(ciPath, "utf8"))
    : undefined;
  const shard = read(isString, manifest, "shard");

  if (shard === undefined || !SHARDS.includes(shard)) {
    throw new Error(
      `Add packages/${dir}/ci.json with a "shard" of ${SHARDS.map((name) => `"${name}"`).join(", ")}. Copy packages/sqlite/ci.json for a destination.`,
    );
  }

  return {
    dir,
    shard,
    runsEveryVerifyTarget: read(isBoolean, manifest, "runsEveryVerifyTarget") === true,
    formalPaths: read(isStrings, manifest, "formalPaths"),
    verifyTargets: read(isStrings, manifest, "verifyTargets") ?? [],
    verifyServiceTargets: read(isStrings, manifest, "verifyServiceTargets") ?? [],
  };
};

const depKeysOf = (manifest: unknown, field: string): ReadonlyArray<string> => {
  const section = read(isObject, manifest, field);
  return section === undefined ? [] : Object.keys(section);
};

const readWorkspace = (root: string) => {
  const packagesDir = join(root, "packages");
  const nameToDir = new Map<string, string>();
  const depsByDir = new Map<string, ReadonlyArray<string>>();

  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    const pkgPath = join(packagesDir, entry.name, "package.json");
    const parsed: unknown =
      entry.isDirectory() && existsSync(pkgPath)
        ? JSON.parse(readFileSync(pkgPath, "utf8"))
        : undefined;
    const pkgName = read(isString, parsed, "name");
    if (pkgName === undefined) {
      continue;
    }
    nameToDir.set(pkgName, entry.name);
    depsByDir.set(entry.name, [
      ...depKeysOf(parsed, "dependencies"),
      ...depKeysOf(parsed, "devDependencies"),
      ...depKeysOf(parsed, "peerDependencies"),
      ...depKeysOf(parsed, "optionalDependencies"),
    ]);
  }

  const reverseDeps = new Map<string, Set<string>>(
    [...depsByDir.keys()].map((dir) => [dir, new Set<string>()]),
  );
  for (const [dir, deps] of depsByDir) {
    for (const depName of deps) {
      const targetDir = nameToDir.get(depName);
      if (targetDir !== undefined) {
        reverseDeps.get(targetDir)?.add(dir);
      }
    }
  }

  const packages = [...depsByDir.keys()].sort().map((dir) => readPackageCi(packagesDir, dir));

  return { reverseDeps, packages };
};

const transitiveClosure = (
  seeds: ReadonlySet<string>,
  reverseDeps: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> => {
  const visited = new Set(seeds);
  const queue = [...seeds];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      continue;
    }
    for (const dependent of reverseDeps.get(current) ?? []) {
      if (!visited.has(dependent)) {
        visited.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return visited;
};

const isSafeNonCode = (file: string): boolean =>
  SAFE_NON_CODE_FILES.has(file) || SAFE_NON_CODE_PREFIXES.some((prefix) => file.startsWith(prefix));

const planFor = (
  packages: ReadonlyArray<PackageCi>,
  nodeMatrix: ReadonlyArray<string>,
  runs: {
    readonly full: boolean;
    readonly tests: (pkg: PackageCi) => boolean;
    readonly verify: (pkg: PackageCi) => boolean;
    readonly build: boolean;
    readonly formal: boolean;
  },
): SelectionPlan => {
  const shard = (name: string) =>
    packages.flatMap((pkg) => (pkg.shard === name && runs.tests(pkg) ? [pkg.dir] : []));

  return {
    full: runs.full,
    nodeMatrix,
    corePackages: shard("core"),
    sqlPackages: shard("sql"),
    fsPackages: shard("fs"),
    build: runs.build,
    formal: runs.formal,
    verifyTargets: packages
      .filter(runs.verify)
      .flatMap((pkg) => pkg.verifyTargets)
      .map((target) => ({ target, args: `--destination ${target}` })),
    verifyServices: packages.flatMap((pkg) =>
      pkg.verifyServiceTargets.map((target) => ({ target, run: runs.verify(pkg) })),
    ),
  };
};

export const planSelection = ({
  event,
  changedFiles,
  root,
}: {
  readonly event: string;
  readonly changedFiles: ReadonlyArray<string> | null;
  readonly root: string;
}): SelectionPlan => {
  const { reverseDeps, packages } = readWorkspace(root);
  const full = planFor(packages, event === "pull_request" ? ["26"] : ["22", "24", "26"], {
    full: true,
    tests: () => true,
    verify: () => true,
    build: true,
    formal: true,
  });

  if (event !== "pull_request" || changedFiles === null || changedFiles.length === 0) {
    return full;
  }

  const formalPaths = [FORMAL_MODELS, ...packages.flatMap((pkg) => pkg.formalPaths ?? [])];
  const directPackages = new Set<string>();
  let formalDirect = false;

  for (const file of changedFiles) {
    if (file.startsWith("packages/")) {
      const pkgDir = file.split("/")[1];
      if (pkgDir !== undefined && reverseDeps.has(pkgDir)) {
        directPackages.add(pkgDir);
        continue;
      }
      return full;
    }
    if (formalPaths.some((prefix) => file.startsWith(prefix))) {
      formalDirect = true;
      continue;
    }
    if (isSafeNonCode(file)) {
      continue;
    }
    return full;
  }

  const affected = transitiveClosure(directPackages, reverseDeps);
  const isAffected = (pkg: PackageCi) => affected.has(pkg.dir);
  const everyVerifyTarget = packages.some((pkg) => pkg.runsEveryVerifyTarget && isAffected(pkg));

  return planFor(packages, ["26"], {
    full: false,
    tests: isAffected,
    verify: (pkg) => everyVerifyTarget || isAffected(pkg),
    build: affected.size > 0,
    formal:
      formalDirect || packages.some((pkg) => pkg.formalPaths !== undefined && isAffected(pkg)),
  });
};

const testArgsFor = (packages: ReadonlyArray<string>): string => {
  const paths = packages.map((pkg) => `packages/${pkg}`).join(" ");
  const includes = packages.map((pkg) => `--coverage.include='packages/${pkg}/src/**'`).join(" ");
  return `${paths} --coverage ${includes}`;
};

export const readChangedFiles = (
  base: string,
  head: string,
  cwd?: string,
): ReadonlyArray<string> | null => {
  try {
    const out = execFileSync("git", ["diff", "--no-renames", "--name-only", `${base}...${head}`], {
      encoding: "utf8",
      cwd,
    });
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  } catch {
    return null;
  }
};

const argValue = (args: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  return idx === -1 ? undefined : args[idx + 1];
};

const main = () => {
  const args = process.argv.slice(2);
  const event = argValue(args, "--event") ?? process.env["GITHUB_EVENT_NAME"] ?? "push";
  const base = argValue(args, "--base");
  const head = argValue(args, "--head") ?? "HEAD";
  const filesArg = argValue(args, "--files");
  const changedFiles =
    filesArg !== undefined
      ? filesArg
          .split(",")
          .map((file) => file.trim())
          .filter((file) => file !== "")
      : event === "pull_request" && base !== undefined
        ? readChangedFiles(base, head)
        : null;

  const plan = planSelection({ event, changedFiles, root: process.cwd() });
  const outputs = {
    full: String(plan.full),
    node_matrix: JSON.stringify(plan.nodeMatrix),
    run_test_core: String(plan.corePackages.length > 0),
    test_core_args: testArgsFor(plan.corePackages),
    run_test_sql: String(plan.sqlPackages.length > 0),
    test_sql_args: testArgsFor(plan.sqlPackages),
    run_test_fs: String(plan.fsPackages.length > 0),
    test_fs_args: testArgsFor(plan.fsPackages),
    run_build: String(plan.build),
    run_formal: String(plan.formal),
    verify_targets: JSON.stringify(plan.verifyTargets),
    ...Object.fromEntries(
      plan.verifyServices.map(({ target, run }) => [`run_verify_${target}`, String(run)]),
    ),
  };

  const githubOutput = process.env["GITHUB_OUTPUT"];
  if (args.includes("--github-output") && githubOutput !== undefined) {
    const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
    appendFileSync(githubOutput, `${lines.join("\n")}\n`);
  }

  console.log(JSON.stringify({ event, changedFiles, plan, outputs }, null, 2));
};

if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  main();
}
