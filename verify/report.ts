export interface TableStats {
  readonly rows: number;
  readonly distinctIds: number;
  readonly loadIds: ReadonlyArray<string | null>;
  readonly maxCursor: string | number | null;
}

export interface Incremental {
  readonly cursor: string | undefined;
  readonly lastValue: string | number | undefined;
  readonly boundary: ReadonlyArray<string>;
}

interface StoredTable {
  readonly writeDisposition: string | undefined;
  readonly columns: ReadonlyArray<string>;
}

export interface StoredState {
  readonly tables: Readonly<Record<string, StoredTable>>;
  readonly resources: Readonly<Record<string, Incremental | null>>;
}

export interface Snapshot {
  readonly tables: Readonly<Record<string, TableStats | "missing">>;
  readonly refunded: ReadonlyArray<number>;
  readonly sample: ReadonlyArray<string>;
  readonly misparented: number;
  readonly state: StoredState | "missing";
  readonly strays: ReadonlyArray<string>;
}

interface RunReport {
  readonly exit: number | undefined;
  readonly loadId: string | undefined;
  readonly outcomes: ReadonlyArray<string>;
  readonly rowCounts: Readonly<Record<string, number>>;
  readonly createdColumns: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly retryable: boolean | undefined;
  readonly kind: string | undefined;
  readonly hint: string | undefined;
  readonly message: string | undefined;
  readonly progress: ReadonlyArray<string>;
}

type Guard<T> = (candidate: unknown) => candidate is T;

const isString: Guard<string> = (candidate) => typeof candidate === "string";
const isNumber: Guard<number> = (candidate) => typeof candidate === "number";
const isBoolean: Guard<boolean> = (candidate) => typeof candidate === "boolean";
const isObject: Guard<object> = (candidate) => typeof candidate === "object" && candidate !== null;

const read = <T>(guard: Guard<T>, value: unknown, ...path: ReadonlyArray<string>) => {
  let current: unknown = value;

  for (const key of path) {
    current = isObject(current) ? Object.getOwnPropertyDescriptor(current, key)?.value : undefined;
  }

  return guard(current) ? current : undefined;
};

const objects = (value: unknown, ...path: ReadonlyArray<string>): ReadonlyArray<object> => {
  const found = read(Array.isArray, value, ...path) ?? [];

  return found.filter(isObject);
};

const entries = (value: unknown, ...path: ReadonlyArray<string>) =>
  Object.entries(read(isObject, value, ...path) ?? {}).map(([key]) => key);

const columnsOf = (table: unknown) =>
  objects(table, "columns").map((column) =>
    [
      read(isString, column, "name"),
      read(isString, column, "type"),
      ...(read(isBoolean, column, "primaryKey") === true ? ["pk"] : []),
    ].join(":"),
  );

const incrementalOf = (state: unknown, name: string): Incremental | null => {
  const incremental = read(isObject, state, "resources", name, "incremental");

  return incremental === undefined
    ? null
    : {
        cursor: read(isString, incremental, "cursor"),
        lastValue:
          read(isString, incremental, "lastValue") ?? read(isNumber, incremental, "lastValue"),
        boundary: (read(Array.isArray, incremental, "boundary") ?? []).filter(isString),
      };
};

export const parseState = (json: string): StoredState => {
  const state: unknown = JSON.parse(json);

  return {
    tables: Object.fromEntries(
      entries(state, "tables").map((name) => [
        name,
        {
          writeDisposition: read(isString, state, "tables", name, "writeDisposition"),
          columns: columnsOf(read(isObject, state, "tables", name)),
        },
      ]),
    ),
    resources: Object.fromEntries(
      entries(state, "resources").map((name) => [name, incrementalOf(state, name)]),
    ),
  };
};

const lastJson = (lines: ReadonlyArray<string>, prefix: string) => {
  const line = lines.findLast((candidate) => candidate.startsWith(prefix));
  const parsed: unknown = line === undefined ? undefined : JSON.parse(line.slice(prefix.length));

  return read(isObject, parsed);
};

const joined = (...parts: ReadonlyArray<string | number | undefined>) =>
  parts.flatMap((part) => (part === undefined ? [] : [String(part)])).join(":");

export const parseRun = (lines: ReadonlyArray<string>): RunReport => {
  const status = lines.findLast((line) => line.startsWith("exit-status "));
  const result = lastJson(lines, "result ");
  const error = lastJson(lines, "run-error ");
  const outcomes = objects(result ?? error, "resources");
  const created = outcomes
    .flatMap((outcome) => objects(outcome, "schemaChanges"))
    .flatMap((change) =>
      read(isString, change, "kind") === "create-table"
        ? [
            [
              read(isString, change, "table", "name") ?? "",
              columnsOf(read(isObject, change, "table")),
            ] as const,
          ]
        : [],
    );

  return {
    exit: status === undefined ? undefined : Number(status.slice("exit-status ".length)),
    loadId: read(isString, result ?? error, "loadId"),
    outcomes: outcomes.map((outcome) =>
      joined(
        read(isString, outcome, "resource"),
        read(isString, outcome, "status"),
        read(isNumber, outcome, "rowCount"),
      ),
    ),
    rowCounts: Object.fromEntries(
      outcomes.map((outcome) => [
        read(isString, outcome, "resource") ?? "",
        read(isNumber, outcome, "rowCount") ?? 0,
      ]),
    ),
    createdColumns: Object.fromEntries(created),
    retryable: read(isBoolean, error, "retryable"),
    kind: read(isString, error, "kind"),
    hint: read(isString, error, "hint"),
    message: read(isString, error, "message"),
    progress: lines.flatMap((line) => {
      if (!line.startsWith("progress ")) {
        return [];
      }

      const event: unknown = JSON.parse(line.slice("progress ".length));

      return [
        joined(
          read(isString, event, "kind"),
          read(isString, event, "resource"),
          read(isNumber, event, "rows"),
        ),
      ];
    }),
  };
};
