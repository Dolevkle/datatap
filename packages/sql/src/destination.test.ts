import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { sqlDestination } from "./destination.ts";
import { SqlDriver } from "./driver.ts";
import { failure, withDriver } from "./sql.test-utils.ts";

const NEVER_ABORTED = new AbortController().signal;

const classify = () => undefined;

const lifecycle = () => {
  const { driver, log } = withDriver();
  const note = (entry: string) =>
    Effect.sync(() => {
      log.push(entry);
    });
  const acquired = Effect.acquireRelease(note("acquire"), () => note("release"));

  return {
    log,
    working: Layer.effect(SqlDriver, acquired.pipe(Effect.as(driver))),
    failing: (error: ReturnType<typeof failure>) =>
      Layer.effect(SqlDriver, acquired.pipe(Effect.andThen(Effect.fail(error)))),
  };
};

describe("a SQL destination", () => {
  it("is named and classifies failures as its options say", () => {
    const destination = sqlDestination({ name: "custom", driver: lifecycle().working, classify });

    expect(destination.name).toBe("custom");
    expect(destination.classify).toBe(classify);
  });

  it("acquires its driver at connect, keeps it for the whole connection and releases it at close", async () => {
    const { log, working } = lifecycle();
    const connection = await sqlDestination({
      name: "custom",
      driver: working,
      classify,
    }).connect();

    expect(log).toStrictEqual(["acquire"]);
    expect(await connection.readState("rows", NEVER_ABORTED)).toBeUndefined();

    const transaction = await connection.begin();

    expect(await transaction.claim("rows", NEVER_ABORTED)).toBeUndefined();
    expect(log.filter((entry) => entry.endsWith("release"))).toStrictEqual([]);

    await connection.close();

    expect(log.at(-1)).toBe("release");
  });

  it("rejects connect with the driver's own error and releases what the driver acquired", async () => {
    const failing = failure("cannot connect");
    const { log, failing: driver } = lifecycle();
    const destination = sqlDestination({ name: "custom", driver: driver(failing), classify });

    await expect(destination.connect()).rejects.toBe(failing.cause);
    expect(log).toStrictEqual(["acquire", "release"]);
  });
});
