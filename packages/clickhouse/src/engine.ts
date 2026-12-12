import { DELETED_COLUMN, VERSION_COLUMN } from "@datatap/core/internal";

export const VERSIONED_ENGINE = `ReplacingMergeTree(${VERSION_COLUMN}, ${DELETED_COLUMN})`;

const VERSIONED = new RegExp(
  `^(?:Shared|Replicated)?ReplacingMergeTree\\((?:[^)]*, )?${VERSION_COLUMN}, ${DELETED_COLUMN}\\) `,
  "u",
);

export const isVersionedEngine = (engineFull: string) => VERSIONED.test(engineFull);
