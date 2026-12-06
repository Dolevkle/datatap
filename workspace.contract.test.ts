import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const repoRoot = import.meta.dirname;
const packagesDir = path.join(repoRoot, "packages");
const internalOnlyPackages = new Set(["@datatap/sql"]);
const forbiddenPublicEffectTypes =
  /\b(?:Effect|Layer|Scope|Stream|Deferred|Fiber|Ref|Semaphore|EffectConnection|EffectTransaction)\b/;

interface PackageManifest {
  readonly name: string | undefined;
  readonly type: string | undefined;
  readonly sideEffects: boolean | undefined;
  readonly dependencies: ReadonlyArray<readonly [string, string]>;
  readonly exports: ReadonlyArray<readonly [string, string]>;
}

const isPlainObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringEntries = (value: unknown): ReadonlyArray<readonly [string, string]> => {
  if (!isPlainObject(value)) {
    return [];
  }

  return Object.entries(value).flatMap(([key, entry]) =>
    typeof entry === "string" ? [[key, entry] as const] : [],
  );
};

const readManifest = (filePath: string): PackageManifest => {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));

  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }

  const entries = new Map<string, unknown>(Object.entries(parsed));
  const name = entries.get("name");
  const type = entries.get("type");
  const sideEffects = entries.get("sideEffects");

  return {
    name: typeof name === "string" ? name : undefined,
    type: typeof type === "string" ? type : undefined,
    sideEffects: typeof sideEffects === "boolean" ? sideEffects : undefined,
    dependencies: stringEntries(entries.get("dependencies")),
    exports: stringEntries(entries.get("exports")),
  };
};

const readTsconfigExtends = (filePath: string): string | undefined => {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));

  if (!isPlainObject(parsed)) {
    return undefined;
  }

  const value = new Map<string, unknown>(Object.entries(parsed)).get("extends");

  return typeof value === "string" ? value : undefined;
};

const exportedSymbolsFrom = (
  dtsSource: string,
): ReadonlyArray<{ readonly target: string; readonly names: ReadonlyArray<string> }> => {
  const results: Array<{ readonly target: string; readonly names: ReadonlyArray<string> }> = [];
  const pattern = /^export\s+(?:type\s+)?\{([^}]+)\}\s+from\s+"(\.[^"]+)";/gm;

  for (const match of dtsSource.matchAll(pattern)) {
    const rawNames = match[1];
    const target = match[2];

    if (rawNames === undefined || target === undefined) {
      continue;
    }

    const names = rawNames
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .map((part) => part.split(/\s+as\s+/)[0]?.trim() ?? "");

    results.push({ target, names });
  }

  return results;
};

const declarationBlockFor = (source: string, symbolName: string): string => {
  const escaped = symbolName.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const start = source.search(
    new RegExp(
      `^export\\s+(?:declare\\s+)?(?:const|function|class|interface|type)\\s+${escaped}\\b`,
      "m",
    ),
  );

  if (start === -1) {
    return "";
  }

  const rest = source.slice(start);
  const nextDecl = rest.slice(1).search(/^(?:export|declare)\s+/m);

  return nextDecl === -1 ? rest : rest.slice(0, nextDecl + 1);
};

describe("workspace architecture contracts", () => {
  it("enforces package layout and umbrella re-export completeness", () => {
    const umbrella = readManifest(path.join(packagesDir, "datatap/package.json"));
    const umbrellaDeps = new Map(umbrella.dependencies);
    const umbrellaExports = new Map(umbrella.exports);
    const packageDirs = readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const violations: Array<string> = [];

    for (const dir of packageDirs) {
      const manifest = readManifest(path.join(packagesDir, dir, "package.json"));
      const pkgExports = new Map(manifest.exports);
      const tsconfigExtends = readTsconfigExtends(path.join(packagesDir, dir, "tsconfig.json"));

      if (manifest.type !== "module") {
        violations.push(`${dir}: type must be "module"`);
      }

      if (manifest.sideEffects !== false) {
        violations.push(`${dir}: sideEffects must be false`);
      }

      if (pkgExports.get(".") !== "./src/index.ts") {
        violations.push(`${dir}: exports["."] must be "./src/index.ts"`);
      }

      if (tsconfigExtends !== "../../tsconfig.base.json") {
        violations.push(`${dir}: tsconfig.json must extend "../../tsconfig.base.json"`);
      }

      if (!existsSync(path.join(packagesDir, dir, "vite.config.ts"))) {
        violations.push(`${dir}: missing vite.config.ts`);
      }

      if (dir === "datatap") {
        continue;
      }

      if (manifest.name === undefined) {
        violations.push(`${dir}: missing package name`);
        continue;
      }

      if (internalOnlyPackages.has(manifest.name)) {
        if (umbrellaDeps.has(manifest.name)) {
          violations.push(`datatap must not depend on internal package ${manifest.name}`);
        }

        if (umbrellaExports.has(`./${dir}`)) {
          violations.push(`datatap must not export internal package ./${dir}`);
        }

        continue;
      }

      if (!umbrellaDeps.has(manifest.name)) {
        violations.push(`datatap must depend on public package ${manifest.name}`);
      }

      for (const subpath of pkgExports.keys()) {
        if (subpath === "./package.json" || subpath === "./internal") {
          continue;
        }

        const expected =
          dir === "core" && subpath === "."
            ? "."
            : subpath === "."
              ? `./${dir}`
              : `./${dir}/${subpath.slice(2)}`;

        if (!umbrellaExports.has(expected)) {
          violations.push(
            `datatap missing umbrella export "${expected}" for ${manifest.name} (${subpath})`,
          );
        }
      }
    }

    if (umbrellaExports.has("./internal")) {
      violations.push('datatap must not export "./internal"');
    }

    if (umbrellaExports.has("./sql")) {
      violations.push('datatap must not export "./sql"');
    }

    expect(violations).toStrictEqual([]);
  });

  describe("public declaration surface", () => {
    const publicEntries: ReadonlyArray<{ readonly pkg: string; readonly entry: string }> = [
      { pkg: "core", entry: "src/index.d.ts" },
      { pkg: "rest", entry: "src/index.d.ts" },
      { pkg: "sqlite", entry: "src/index.d.ts" },
      { pkg: "postgres", entry: "src/index.d.ts" },
      { pkg: "duckdb", entry: "src/index.d.ts" },
      { pkg: "filesystem", entry: "src/index.d.ts" },
      { pkg: "filesystem", entry: "src/s3.d.ts" },
    ];
    let outRoot = "";

    beforeAll(() => {
      outRoot = mkdtempSync(path.join(tmpdir(), "datatap-dts-contract-"));
      const tscBin = path.join(repoRoot, "node_modules/.bin/tsc");
      const uniquePkgs = Array.from(new Set(publicEntries.map(({ pkg }) => pkg)));

      for (const pkg of uniquePkgs) {
        execFileSync(
          tscBin,
          [
            "--project",
            path.join(packagesDir, pkg, "tsconfig.json"),
            "--noEmit",
            "false",
            "--declaration",
            "--emitDeclarationOnly",
            "--outDir",
            path.join(outRoot, pkg),
          ],
          { cwd: repoRoot, stdio: "pipe" },
        );
      }
    });

    afterAll(() => {
      if (outRoot.length > 0) {
        rmSync(outRoot, { recursive: true, force: true });
      }
    });

    it("keeps Effect runtime types out of emitted public declarations", () => {
      const leaks: Array<string> = [];

      for (const { pkg, entry } of publicEntries) {
        const entryPath = path.join(outRoot, pkg, entry);
        const entryDts = readFileSync(entryPath, "utf8");

        if (forbiddenPublicEffectTypes.test(entryDts)) {
          leaks.push(`${pkg}/${entry} directly mentions Effect runtime type`);
        }

        for (const { target, names } of exportedSymbolsFrom(entryDts)) {
          const targetDtsPath = path.resolve(
            path.dirname(entryPath),
            target.replace(/\.ts$/, ".d.ts"),
          );

          if (!existsSync(targetDtsPath)) {
            leaks.push(`${pkg}/${entry} -> missing declaration ${target}`);
            continue;
          }

          const targetDts = readFileSync(targetDtsPath, "utf8");

          for (const name of names) {
            const block = declarationBlockFor(targetDts, name);

            if (forbiddenPublicEffectTypes.test(block)) {
              leaks.push(`${pkg}/${entry} -> ${name} (${target}) leaks Effect type`);
            }
          }
        }
      }

      expect(leaks).toStrictEqual([]);
    });
  });

  it("keeps .agents/skills and .claude/skills symlinks valid and in sync", () => {
    const agentsSkillsDir = path.join(repoRoot, ".agents/skills");
    const claudeSkillsDir = path.join(repoRoot, ".claude/skills");
    const issues: Array<string> = [];

    const agentSkills = existsSync(agentsSkillsDir)
      ? readdirSync(agentsSkillsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
      : [];

    for (const skill of agentSkills) {
      const linkPath = path.join(claudeSkillsDir, skill);

      if (!existsSync(linkPath) || !lstatSync(linkPath).isSymbolicLink()) {
        issues.push(`.claude/skills/${skill} must be a symlink to .agents/skills/${skill}`);
        continue;
      }

      if (realpathSync(linkPath) !== realpathSync(path.join(agentsSkillsDir, skill))) {
        issues.push(`.claude/skills/${skill} resolves to wrong target`);
      }
    }

    if (existsSync(claudeSkillsDir)) {
      for (const entry of readdirSync(claudeSkillsDir, { withFileTypes: true })) {
        const entryPath = path.join(claudeSkillsDir, entry.name);

        if (!existsSync(entryPath)) {
          issues.push(`.claude/skills/${entry.name} is a broken symlink`);
        }
      }
    }

    expect(issues).toStrictEqual([]);
  });
});
