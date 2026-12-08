import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig } from "vite-plus";
import type { UserConfig } from "vite-plus";
import rootConfig from "./vite.config.ts";

const packagesDir = path.join(import.meta.dirname, "packages");

const packageConfigs = await Promise.all(
  readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(async (entry) => {
      const loaded: unknown = await import(
        pathToFileURL(path.join(packagesDir, entry.name, "vite.config.ts")).href
      );
      const exported: unknown =
        typeof loaded === "object" && loaded !== null && "default" in loaded
          ? loaded.default
          : undefined;
      const config: UserConfig = typeof exported === "object" && exported !== null ? exported : {};
      return [entry.name, config] as const;
    }),
);

const workspaceSources = [
  {
    find: /^@datatap\/testing$/,
    replacement: path.join(import.meta.dirname, "testing/src/index.ts"),
  },
  { find: /^@datatap\/([^/]+)\/internal$/, replacement: `${packagesDir}/$1/src/internal.ts` },
  { find: /^@datatap\/([^/]+)$/, replacement: `${packagesDir}/$1/src/index.ts` },
];

const listFromEnv = (variable: string) =>
  process.env[variable]
    ?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean) ?? [];

const selectedProjects = listFromEnv("STRYKER_PROJECTS");
const selectedTests = listFromEnv("STRYKER_TESTS");

const testsInPackage = (name: string) =>
  selectedTests
    .filter((test) => test.startsWith(`packages/${name}/`))
    .map((test) => test.slice(`packages/${name}/`.length));

const projects = packageConfigs
  .filter(([name]) => selectedProjects.length === 0 || selectedProjects.includes(name))
  .filter(([name]) => selectedTests.length === 0 || testsInPackage(name).length > 0)
  .map(([name, { pack: _pack, ...packageConfig }]): UserConfig => {
    const test = { ...packageConfig.test, name };
    const tests = testsInPackage(name);
    if (tests.length > 0) {
      test.include = tests;
    }
    return {
      ...packageConfig,
      root: path.join(packagesDir, name),
      resolve: { alias: workspaceSources },
      test,
    };
  });

const sharedDatabaseUrl = process.env["DATATAP_TEST_DATABASE_URL"] ?? "";

if (projects.some((project) => project.test?.name === "postgres") && sharedDatabaseUrl === "") {
  throw new Error(
    [
      "Every Stryker worker, and every restart after a timed-out mutant, would start its own Postgres container.",
      'Share one database: DATATAP_TEST_DATABASE_URL="$(verify/scripts/postgres.sh up)" vp run mutate ...',
      "Or leave the Postgres tests out: STRYKER_PROJECTS=core,sqlite,rest,datatap vp run mutate ...",
    ].join("\n"),
  );
}

const sharedClickhouseUrl = process.env["DATATAP_TEST_CLICKHOUSE_URL"] ?? "";

if (projects.some((project) => project.test?.name === "clickhouse") && sharedClickhouseUrl === "") {
  throw new Error(
    [
      "Every Stryker worker, and every restart after a timed-out mutant, would start its own ClickHouse container.",
      "Share one server: docker run -d --name datatap-clickhouse -p 8123:8123 -e CLICKHOUSE_USER=test -e CLICKHOUSE_PASSWORD=test clickhouse/clickhouse-server:25.8-alpine",
      'then DATATAP_TEST_CLICKHOUSE_URL="http://test:test@127.0.0.1:8123/default" vp run mutate ...',
      "Or leave the ClickHouse tests out: STRYKER_PROJECTS=core,sqlite,rest,datatap vp run mutate ...",
    ].join("\n"),
  );
}

const sharedS3Endpoint = process.env["DATATAP_TEST_S3_ENDPOINT"] ?? "";

if (projects.some((project) => project.test?.name === "filesystem") && sharedS3Endpoint === "") {
  throw new Error(
    [
      "Every Stryker worker, and every restart after a timed-out mutant, would start its own Floci container.",
      'Share one endpoint: DATATAP_TEST_S3_ENDPOINT="$(verify/scripts/floci.sh up)" vp run mutate ...',
      "Or leave the filesystem tests out: STRYKER_PROJECTS=core,sqlite,rest,datatap,postgres vp run mutate ...",
    ].join("\n"),
  );
}

export default defineConfig({
  test: {
    ...rootConfig.test,
    projects,
  },
});
