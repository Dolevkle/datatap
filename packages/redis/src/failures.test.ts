import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { classifyRedisError } from "./failures.ts";
import { freshPrefix, openClient, serverUrl } from "./redis.test-utils.ts";

const UNREACHABLE = {
  kind: "transient",
  hint: "Redis refused, dropped or did not answer the connection. Check that the server is running and reachable, then run again.",
};

const UNAVAILABLE = {
  kind: "transient",
  hint: "Redis is loading its data, is busy with a script, is out of memory or is read-only for now. Run again.",
};

const REJECTED = {
  kind: "auth",
  hint: "Redis rejected the credentials, or the user lacks a permission. datatap needs EVAL, GET, SET, UNLINK, DEL and the hash and sorted set commands on the keys under the key prefix.",
};

const rejection = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("classifying the errors Redis raises", () => {
  it.effect("treats a refused connection as transient", () =>
    Effect.promise(async () => {
      const error = await rejection(openClient("redis://127.0.0.1:1").connect());

      expect(classifyRedisError(error)).toStrictEqual(UNREACHABLE);
    }),
  );

  it.effect("treats a wrong password and a missing permission as auth", () =>
    Effect.promise(async () => {
      const user = freshPrefix("limited");
      const client = openClient(serverUrl);

      await client.connect();
      await client.sendCommand(["ACL", "SETUSER", user, "on", ">secret", "~*", "+get"]);

      const wrongPassword = await rejection(client.sendCommand(["AUTH", user, "wrong"]));

      await client.sendCommand(["AUTH", user, "secret"]);

      const noPermission = await rejection(client.sendCommand(["EVAL", "return 1", "0"]));

      await client.close();

      const admin = openClient(serverUrl);

      await admin.connect();
      await admin.sendCommand(["ACL", "DELUSER", user]);
      await admin.close();

      expect([wrongPassword, noPermission].map(classifyRedisError)).toStrictEqual([
        REJECTED,
        REJECTED,
      ]);
    }),
  );

  it.each([
    {
      error: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      want: UNREACHABLE,
    },
    { error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), want: UNREACHABLE },
    { error: new Error("LOADING Redis is loading the dataset in memory"), want: UNAVAILABLE },
    { error: new Error("BUSY Redis is busy running a script."), want: UNAVAILABLE },
    {
      error: new Error("OOM command not allowed when used memory > 'maxmemory'."),
      want: UNAVAILABLE,
    },
    {
      error: new Error("READONLY You can't write against a read only replica."),
      want: UNAVAILABLE,
    },
    { error: new Error("NOAUTH Authentication required."), want: REJECTED },
    { error: new Error("ERR unknown command"), want: undefined },
    { error: Object.assign(new Error("LOADING"), { code: "EUNKNOWN" }), want: undefined },
    { error: "LOADING", want: undefined },
    { error: new Error("connection lost"), want: undefined },
    {
      error: Object.assign(new Error("BUSY Redis is busy running a script."), { code: 1 }),
      want: UNAVAILABLE,
    },
  ])("classifies $error as $want", ({ error, want }) => {
    expect(classifyRedisError(error)).toStrictEqual(want);
  });
});
