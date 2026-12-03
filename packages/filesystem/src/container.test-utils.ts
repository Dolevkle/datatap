import { GenericContainer, Wait } from "testcontainers";
import type { TestProject } from "vite-plus/test/node";

declare module "vite-plus/test" {
  interface ProvidedContext {
    readonly s3Endpoint: string;
  }
}

const FLOCI_PORT = 4566;

export const setup = async (project: TestProject) => {
  const sharedEndpoint = process.env["DATATAP_TEST_S3_ENDPOINT"];
  if (sharedEndpoint !== undefined && sharedEndpoint !== "") {
    project.provide("s3Endpoint", sharedEndpoint);
    return async () => {};
  }

  const container = await new GenericContainer("floci/floci:2.6.0")
    .withExposedPorts(FLOCI_PORT)
    .withWaitStrategy(Wait.forHealthCheck())
    .start();

  project.provide(
    "s3Endpoint",
    `http://${container.getHost()}:${container.getMappedPort(FLOCI_PORT)}`,
  );

  return async () => {
    await container.stop();
  };
};
