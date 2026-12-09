import { ClickHouseContainer } from "@testcontainers/clickhouse";
import type { TestProject } from "vite-plus/test/node";

declare module "vite-plus/test" {
  interface ProvidedContext {
    readonly clickhouseUrl: string;
  }
}

export const setup = async (project: TestProject) => {
  const sharedUrl = process.env["DATATAP_TEST_CLICKHOUSE_URL"];
  if (sharedUrl !== undefined && sharedUrl !== "") {
    project.provide("clickhouseUrl", sharedUrl);
    return async () => {};
  }

  const container = await new ClickHouseContainer(
    "clickhouse/clickhouse-server:25.8-alpine",
  ).start();

  project.provide("clickhouseUrl", container.getConnectionUrl());

  return async () => {
    await container.stop();
  };
};
