import { redis } from "datatap/redis";
import { createClient } from "redis";

export interface RedisTarget {
  readonly url: string;
  readonly keyPrefix: string;
}

interface TargetOptions {
  readonly redis?: string | undefined;
  readonly "key-prefix": string;
}

export const redisTarget = (options: TargetOptions): RedisTarget | undefined =>
  options.redis === undefined
    ? undefined
    : { url: options.redis, keyPrefix: options["key-prefix"] };

export const openClient = (url: string) => {
  const client = createClient({ url, socket: { reconnectStrategy: false } });

  client.on("error", () => {});

  return client;
};

export const redisDestination = (target: RedisTarget) => {
  const client = openClient(target.url);
  let connecting: Promise<unknown> | undefined;

  return {
    destination: redis({
      client: {
        sendCommand: async (args) => {
          connecting ??= client.connect();
          await connecting;

          return client.sendCommand(args);
        },
      },
      keyPrefix: target.keyPrefix,
    }),
    close: async () => {
      if (client.isOpen) {
        await client.close();
      }
    },
  };
};
