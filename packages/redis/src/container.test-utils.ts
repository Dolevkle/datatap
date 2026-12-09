import { GenericContainer } from "testcontainers";
import type { TestProject } from "vite-plus/test/node";

declare module "vite-plus/test" {
  interface ProvidedContext {
    readonly redisUrl: string;
  }
}

const REDIS_PORT = 6379;

export const setup = async (project: TestProject) => {
  const sharedUrl = process.env["DATATAP_TEST_REDIS_URL"];
  if (sharedUrl !== undefined && sharedUrl !== "") {
    project.provide("redisUrl", sharedUrl);
    return async () => {};
  }

  const container = await new GenericContainer("redis:8-alpine")
    .withExposedPorts(REDIS_PORT)
    .start();

  project.provide(
    "redisUrl",
    `redis://${container.getHost()}:${container.getMappedPort(REDIS_PORT)}`,
  );

  return async () => {
    await container.stop();
  };
};
