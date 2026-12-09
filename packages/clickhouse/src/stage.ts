import { quoteIdentifier } from "./quoting.ts";

export const truncateTable = (name: string) => `TRUNCATE TABLE ${quoteIdentifier(name)}`;

export const dropTable = (name: string) => `DROP TABLE IF EXISTS ${quoteIdentifier(name)}`;

export const movePartition = (stage: string, target: string) =>
  `ALTER TABLE ${quoteIdentifier(stage)} MOVE PARTITION tuple() TO TABLE ${quoteIdentifier(target)}`;

export const replacePartition = (target: string, stage: string) =>
  `ALTER TABLE ${quoteIdentifier(target)} REPLACE PARTITION tuple() FROM ${quoteIdentifier(stage)}`;
