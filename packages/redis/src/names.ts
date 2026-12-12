import type { KeyPart, KeyParts } from "./entry.ts";
import { InvalidKey } from "./key-failures.ts";

const RESERVED = "_datatap";

const partText = (part: KeyPart) =>
  typeof part === "string" ? part.replaceAll("%", "%25").replaceAll(":", "%3A") : String(part);

const rowParts = (parts: KeyParts) => {
  const texts = parts.map((part) => {
    if (part === null || part === undefined) {
      throw new InvalidKey({
        message: `A key part is ${String(part)}. The parts were [${parts.map(String).join(", ")}].`,
      });
    }

    return partText(part);
  });

  if (texts.length === 0 || texts[0] === RESERVED) {
    throw new InvalidKey({
      message:
        texts.length === 0
          ? "A key has no parts."
          : `A key starts with ${RESERVED}, which datatap keeps for its own keys.`,
    });
  }

  return texts;
};

export interface Keyspace {
  readonly row: (parts: KeyParts) => string;
  readonly state: (table: string) => string;
  readonly index: (table: string) => string;
  readonly stage: (transaction: string) => string;
}

export const keyspace = (keyPrefix: string | undefined): Keyspace => {
  const join = (parts: ReadonlyArray<string>) =>
    (keyPrefix === undefined ? parts : [keyPrefix, ...parts]).join(":");
  const internal = (kind: string) => (name: string) => join([RESERVED, kind, partText(name)]);

  return {
    row: (parts) => join(rowParts(parts)),
    state: internal("state"),
    index: internal("keys"),
    stage: internal("stage"),
  };
};
