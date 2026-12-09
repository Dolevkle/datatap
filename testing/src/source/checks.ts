import { datatap, memory } from "@datatap/core";
import type { Row } from "@datatap/core";

import { toInt64 } from "../arbitraries.test-utils.ts";
import type { IncrementalScenario, TypeScenario, FullScenario, KeyScenario } from "./scenarios.ts";
import type { SourceHarness } from "./harness.ts";
import { asBigInt, BASE_SECONDS, byId, isoMicros, labelOf, storedRows } from "./support.ts";
import type { SourceColumn, SourceColumnType, SourceRecord } from "./values.ts";

const LABELLED: ReadonlyArray<SourceColumn> = [
  { name: "id", type: "int64" },
  { name: "label", type: "text" },
];

const VERSIONED: ReadonlyArray<SourceColumn> = [
  ...LABELLED,
  { name: "updated_at", type: "timestamp" },
];

const versioned = (id: number, version: number, micros: number): SourceRecord => ({
  id: BigInt(id),
  label: labelOf(id, version),
  updated_at: isoMicros(BASE_SECONDS, micros),
});

const labelled = (id: number) => ({ id: BigInt(id), label: labelOf(id) });

export const checkFull = async (harness: SourceHarness, scenario: typeof FullScenario.Type) => {
  const ids = [...new Set(scenario.ids)];
  const destination = memory();

  await harness.createTable("items", LABELLED, ["id"]);
  await harness.insertRows("items", ids.map(labelled));

  const pageSize = scenario.pageSize;

  await datatap({ destination, batchSize: scenario.batchSize }).run(
    scenario.keyed
      ? harness.source.table("items", { primaryKey: ["id"], pageSize })
      : harness.source.table("items", { pageSize }),
  );

  return {
    actual: byId(storedRows(destination, "items")),
    expected: ids.toSorted((left, right) => left - right).map(labelled),
  };
};

const SAVED: ReadonlyArray<SourceColumn> = [
  { name: "_datatap_load_id", type: "text" },
  ...LABELLED,
];

export const checkSaved = async (harness: SourceHarness) => {
  const destination = memory();

  await harness.createTable("items", SAVED, ["id"]);
  await harness.insertRows("items", [{ _datatap_load_id: "an-earlier-run", ...labelled(1) }]);

  const run = await datatap({ destination }).run(
    harness.source.table("items", { primaryKey: ["id"] }),
  );

  return {
    actual: {
      loadIds: destination.rows("items").map((row) => row["_datatap_load_id"]),
      rows: byId(storedRows(destination, "items")),
    },
    expected: { loadIds: [run.loadId], rows: [labelled(1)] },
  };
};

export const checkIncremental = async (
  harness: SourceHarness,
  scenario: typeof IncrementalScenario.Type,
) => {
  const before = [...new Set(scenario.before)];
  const fresh = [...new Set(scenario.fresh)];
  const changed = before.filter((_, index) => scenario.changed[index] === true);
  const newest = Math.max(before.length - 1, 0) * 3;
  const destination = memory();
  const tap = datatap({ destination, batchSize: 2 });
  const resource = harness.source.table("items", {
    write: "merge",
    primaryKey: ["id"],
    cursor: { field: "updated_at" },
    pageSize: scenario.pageSize,
  });

  await harness.createTable("items", VERSIONED, ["id"]);
  await harness.insertRows(
    "items",
    before.map((id, index) => versioned(id, 1, index * 3)),
  );
  await tap.run(resource);

  const updates = [
    ...changed.map((id, index) => versioned(id, 2, newest + 1 + index)),
    ...fresh.map((id, index) => versioned(id, 1, scenario.tie ? newest : newest + 1 + index)),
  ];

  await harness.replaceRows("items", updates);

  const second = await tap.run(resource);
  const expected = new Map([
    ...before.map((id) => [id, labelOf(id)] as const),
    ...updates.map(({ id, label }) => [Number(id), String(label)] as const),
  ]);

  return {
    actual: {
      rows: byId(storedRows(destination, "items")),
      loaded: second.resources[0]?.status === "loaded" ? second.resources[0].rowCount : undefined,
    },
    expected: {
      rows: [...expected]
        .toSorted(([left], [right]) => left - right)
        .map(([id, label]) => ({ id: BigInt(id), label })),
      loaded: updates.length,
    },
  };
};

const keyText = (first: bigint | undefined, second: unknown) => `${first}|${String(second)}`;

export const checkKeys = async (harness: SourceHarness, scenario: typeof KeyScenario.Type) => {
  const keys = [
    ...new Map(
      scenario.keys.map((key) => [keyText(toInt64(key.number), key.text), key] as const),
    ).values(),
  ];
  const destination = memory();

  await harness.createTable(
    "items",
    [
      { name: "k0", type: "int64" },
      { name: "k1", type: "text" },
      { name: "ts", type: "timestamp" },
    ],
    ["k0", "k1"],
  );
  await harness.insertRows(
    "items",
    keys.map((key) => ({
      k0: toInt64(key.number),
      k1: key.text,
      ts: isoMicros(BASE_SECONDS + key.second, key.micros),
    })),
  );
  await datatap({ destination, batchSize: 2 }).run(
    harness.source.table("items", {
      write: "merge",
      primaryKey: ["k0", "k1"],
      cursor: { field: "ts" },
      pageSize: scenario.pageSize,
    }),
  );

  return {
    actual: storedRows(destination, "items")
      .map((row) => keyText(asBigInt(row["k0"]), row["k1"]))
      .toSorted(),
    expected: keys.map((key) => keyText(toInt64(key.number), key.text)).toSorted(),
  };
};

const COLUMN_TYPES: Readonly<Record<SourceColumnType, string>> = {
  int64: "bigint",
  double: "double",
  text: "text",
  timestamp: "timestamp",
  bool: "bool",
};

const epochMicros = (seconds: number, micros: number) =>
  BigInt(seconds) * 1_000_000n + BigInt(micros);

const cellOf = (type: SourceColumnType, row: (typeof TypeScenario.Type)["rows"][number]) => {
  switch (type) {
    case "int64": {
      const value = row.int64 === null ? null : toInt64(row.int64);

      return { stored: value, landed: value };
    }
    case "double": {
      const value = row.double === null ? null : row.double + 0.5;

      return { stored: value, landed: value };
    }
    case "text": {
      return { stored: row.text, landed: row.text };
    }
    case "bool": {
      return { stored: row.bool, landed: row.bool };
    }
    case "timestamp": {
      const { timestamp } = row;

      return timestamp === null
        ? { stored: null, landed: null }
        : {
            stored: isoMicros(BASE_SECONDS + timestamp.second, timestamp.micros),
            landed: epochMicros(BASE_SECONDS + timestamp.second, timestamp.micros),
          };
    }
  }
};

const ISO_MICROS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/;

const instantMicros = (value: string) => {
  const match = ISO_MICROS.exec(value);

  return match === null
    ? value
    : BigInt(Date.parse(`${match[1]}${match[3]}`)) * 1000n +
        BigInt((match[2] ?? "").padEnd(6, "0"));
};

const landedValue = (type: SourceColumnType, value: Row[string] | undefined) => {
  if (value === null || value === undefined) {
    return null;
  }

  if (type === "timestamp") {
    return typeof value === "string" ? instantMicros(value) : value;
  }

  return type === "int64" ? (asBigInt(value) ?? value) : value;
};

export const checkTypes = async (
  harness: SourceHarness,
  types: ReadonlyArray<SourceColumnType>,
  scenario: typeof TypeScenario.Type,
) => {
  const destination = memory();

  await harness.createTable(
    "items",
    [{ name: "id", type: "int64" }, ...types.map((type) => ({ name: `c_${type}`, type }))],
    ["id"],
  );
  await harness.insertRows(
    "items",
    scenario.rows.map((row, index) => ({
      id: BigInt(index + 1),
      ...Object.fromEntries(types.map((type) => [`c_${type}`, cellOf(type, row).stored])),
    })),
  );
  await datatap({ destination, batchSize: 2 }).run(
    harness.source.table("items", { primaryKey: ["id"], pageSize: scenario.pageSize }),
  );

  const rows = storedRows(destination, "items").toSorted((left, right) =>
    Number((asBigInt(left["id"]) ?? 0n) - (asBigInt(right["id"]) ?? 0n)),
  );
  const columns = destination.tables().find(({ name }) => name === "items")?.columns ?? [];

  return {
    actual: types.map((type) => ({
      type,
      columnType: columns.find(({ name }) => name === `c_${type}`)?.type,
      values: rows.map((row) => landedValue(type, row[`c_${type}`])),
    })),
    expected: types.map((type) => ({
      type,
      columnType: scenario.rows.some((row) => cellOf(type, row).landed !== null)
        ? COLUMN_TYPES[type]
        : undefined,
      values: scenario.rows.map((row) => cellOf(type, row).landed),
    })),
  };
};
