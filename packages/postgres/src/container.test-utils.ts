import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { TestProject } from "vite-plus/test/node";

declare module "vite-plus/test" {
  interface ProvidedContext {
    readonly databaseUrl: string;
  }
}

export const setup = async (project: TestProject) => {
  const container = await new PostgreSqlContainer("postgres:17-alpine").start();

  project.provide("databaseUrl", container.getConnectionUri());

  return async () => {
    await container.stop();
  };
};
