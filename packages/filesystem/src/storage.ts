import type { FailureClassification } from "@datatap/core";

export interface StoredObject {
  readonly body: Uint8Array;
  readonly version: string;
}

export interface Upload {
  readonly part: (bytes: Uint8Array) => Promise<void>;
  readonly complete: () => Promise<void>;
  readonly abort: () => Promise<void>;
}

export interface WriteCondition {
  readonly ifVersion: string | null;
}

export interface Storage {
  readonly read: (key: string) => Promise<StoredObject | undefined>;
  readonly write: (key: string, body: Uint8Array, condition: WriteCondition) => Promise<void>;
  readonly upload: (key: string) => Promise<Upload>;
  readonly delete: (key: string) => Promise<void>;
  readonly classify?: ((error: unknown) => FailureClassification | undefined) | undefined;
}
