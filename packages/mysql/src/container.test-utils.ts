import { MySqlContainer } from "@testcontainers/mysql";
import type { TestProject } from "vite-plus/test/node";

declare module "vite-plus/test" {
  interface ProvidedContext {
    readonly mysqlUrl: string;
  }
}

export const setup = async (project: TestProject) => {
  const sharedMysqlUrl = process.env["DATATAP_TEST_MYSQL_URL"];
  if (sharedMysqlUrl !== undefined && sharedMysqlUrl !== "") {
    project.provide("mysqlUrl", sharedMysqlUrl);
    return async () => {};
  }

  const container = await new MySqlContainer("mysql:8.4").start();

  project.provide("mysqlUrl", `${container.getConnectionUri(true)}?allowPublicKeyRetrieval=true`);

  return async () => {
    await container.stop();
  };
};
