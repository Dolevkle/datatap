import { DELETED_COLUMN, VERSION_COLUMN } from "@datatap/core/internal";

export const VERSIONED_ENGINE = `ReplacingMergeTree(${VERSION_COLUMN}, ${DELETED_COLUMN})`;

export const isVersionedEngine = (engineFull: string) =>
  engineFull.startsWith(`${VERSIONED_ENGINE} `);
