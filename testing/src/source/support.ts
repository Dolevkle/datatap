import type { MemoryDestination, Row } from "@datatap/core";
import { Predicate } from "effect";

const LOAD_ID = "_datatap_load_id";

export const BASE_SECONDS = 1_767_225_600;

export const isoMicros = (seconds: number, micros: number) =>
  `${new Date(seconds * 1000).toISOString().slice(0, 19)}.${String(micros).padStart(6, "0")}Z`;

export const labelOf = (id: number, version = 1) => `v${version}:${id}`;

export const asBigInt = (value: Row[string] | undefined) =>
  Predicate.isBigInt(value) ? value : Predicate.isNumber(value) ? BigInt(value) : undefined;

export const storedRows = (destination: MemoryDestination, table: string) =>
  destination.tables().some(({ name }) => name === table)
    ? destination
        .rows(table)
        .map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== LOAD_ID)))
    : [];

export const byId = (rows: ReadonlyArray<Row>) =>
  rows
    .map((row) => ({ id: asBigInt(row["id"]), label: row["label"] }))
    .toSorted((left, right) => Number((left.id ?? 0n) - (right.id ?? 0n)));
