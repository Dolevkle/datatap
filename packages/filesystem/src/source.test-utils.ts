import type { Resource } from "@datatap/core";
import { Predicate } from "effect";

import type { Storage } from "./storage.ts";

const POSITION = Symbol.for("@datatap/core/position");

export const csvOf = (ids: ReadonlyArray<string>) =>
  `id,n\n${ids.map((id, index) => `${id},${index}`).join("\n")}${ids.length === 0 ? "" : "\n"}`;

export const idsOf = (stem: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${stem}#${index + 1}`);

export const store = async (storage: Storage, key: string, text: string) => {
  const upload = await storage.upload(key);
  await upload.part(new TextEncoder().encode(text));
  await upload.complete();
};

const positionOf = (item: unknown) =>
  Predicate.hasProperty(item, POSITION) ? String(item[POSITION]) : undefined;

const load = (resource: Resource, resumeFrom: string | undefined) =>
  resource.load({
    lastValue: undefined,
    resumeFrom,
    signal: new AbortController().signal,
    setEstimatedTotal: () => {},
  });

export const batchesOf = async (resource: Resource, resumeFrom: string | undefined) => {
  const batches: Array<{ readonly ids: ReadonlyArray<string>; readonly position: string }> = [];

  for await (const item of load(resource, resumeFrom)) {
    const items: ReadonlyArray<unknown> = Array.isArray(item) ? item : [item];
    const position = items.map(positionOf).find((found) => found !== undefined);

    batches.push({
      ids: items.flatMap((row) => (Predicate.hasProperty(row, "id") ? [String(row.id)] : [])),
      position: position ?? "",
    });
  }

  return batches;
};
