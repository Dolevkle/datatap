import { readdirSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "vite-plus";
import type { UserConfig } from "vite-plus";
import clickhouse from "./packages/clickhouse/vite.config.ts";
import core from "./packages/core/vite.config.ts";
import datatap from "./packages/datatap/vite.config.ts";
import duckdb from "./packages/duckdb/vite.config.ts";
import filesystem from "./packages/filesystem/vite.config.ts";
import graphql from "./packages/graphql/vite.config.ts";
import mysql from "./packages/mysql/vite.config.ts";
import postgres from "./packages/postgres/vite.config.ts";
import redis from "./packages/redis/vite.config.ts";
import rest from "./packages/rest/vite.config.ts";
import sql from "./packages/sql/vite.config.ts";
import sqlite from "./packages/sqlite/vite.config.ts";
import rootConfig from "./vite.config.ts";

const packageConfigs = {
  clickhouse,
  core,
  datatap,
  duckdb,
  filesystem,
  graphql,
  mysql,
  postgres,
  redis,
  rest,
  sql,
  sqlite,
} satisfies Record<string, UserConfig>;

const packagesDir = path.join(import.meta.dirname, "packages");

const unlistedPackages = readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !(entry.name in packageConfigs))
  .map((entry) => entry.name);

if (unlistedPackages.length > 0) {
  throw new Error(
    `Add packages/${unlistedPackages.join(", packages/")} to packageConfigs in vitest.stryker.config.ts, or Stryker will not run its tests.`,
  );
}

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

const projects = Object.entries(packageConfigs)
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

const sharedMysqlUrl = process.env["DATATAP_TEST_MYSQL_URL"] ?? "";

if (projects.some((project) => project.test?.name === "mysql") && sharedMysqlUrl === "") {
  throw new Error(
    [
      "Every Stryker worker, and every restart after a timed-out mutant, would start its own MySQL container.",
      'Share one server: DATATAP_TEST_MYSQL_URL="$(verify/scripts/mysql.sh up)" vp run mutate ...',
      "Or leave the MySQL tests out: STRYKER_PROJECTS=core,sqlite,rest,datatap vp run mutate ...",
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

const sharedRedisUrl = process.env["DATATAP_TEST_REDIS_URL"] ?? "";

if (projects.some((project) => project.test?.name === "redis") && sharedRedisUrl === "") {
  throw new Error(
    [
      "Every Stryker worker, and every restart after a timed-out mutant, would start its own Redis container.",
      'Share one server: DATATAP_TEST_REDIS_URL="$(verify/scripts/redis.sh up)" vp run mutate ...',
      "Or leave the Redis tests out: STRYKER_PROJECTS=core,sqlite,rest,datatap vp run mutate ...",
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
