export type RedisReply = string | number | null | ReadonlyArray<RedisReply>;

export interface RedisClient {
  readonly sendCommand: (args: Array<string>) => Promise<RedisReply>;
}
