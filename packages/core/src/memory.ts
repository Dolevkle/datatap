import type { Destination, DestinationTransaction, Row, SchemaChange } from "./destination.ts";
import { canonicalJson } from "./engine/fingerprint.ts";
import type { TableSchema } from "./schema/types.ts";

interface StoredTable {
  readonly schema: TableSchema;
  readonly rows: ReadonlyArray<Row>;
}

interface Snapshot {
  readonly tables: ReadonlyMap<string, StoredTable>;
  readonly states: ReadonlyMap<string, string>;
}

/** An in-memory destination with real transactions. Useful in tests and for trying datatap out. */
export interface MemoryDestination extends Destination {
  readonly tables: () => ReadonlyArray<TableSchema>;
  readonly rows: (table: string) => ReadonlyArray<Row>;
}

const keyOf = (schema: TableSchema, row: Row) =>
  canonicalJson(schema.columns.filter((column) => column.primaryKey).map(({ name }) => row[name]));

const applyChange = (tables: Map<string, StoredTable>, change: SchemaChange) => {
  if (change.kind === "create-table" && tables.has(change.table.name)) {
    throw new Error(`Table "${change.table.name}" already exists.`);
  }

  const rows = tables.get(change.table.name)?.rows ?? [];

  tables.set(change.table.name, { schema: change.table, rows });
};

const requireTable = (tables: ReadonlyMap<string, StoredTable>, name: string) => {
  const table = tables.get(name);

  if (table === undefined) {
    throw new Error(`Table "${name}" does not exist.`);
  }

  return table;
};

/** Creates an in-memory destination. Data lives as long as the returned object. */
export const memory = (): MemoryDestination => {
  let committed: Snapshot = { tables: new Map(), states: new Map() };
  let open = false;

  const begin = (): DestinationTransaction => {
    if (open) {
      throw new Error("The memory destination supports one open transaction at a time.");
    }

    open = true;

    const tables = new Map(committed.tables);
    const states = new Map(committed.states);
    const finish = () => {
      open = false;
    };

    const write = (schema: TableSchema, rows: ReadonlyArray<Row>, upsert: boolean) => {
      const existing = requireTable(tables, schema.name).rows;
      const merged = upsert
        ? [...new Map([...existing, ...rows].map((row) => [keyOf(schema, row), row])).values()]
        : [...existing, ...rows];

      tables.set(schema.name, { schema, rows: merged });
    };

    return {
      applySchemaChanges: async (changes) => {
        for (const change of changes) {
          applyChange(tables, change);
        }
      },
      truncate: async (schema) => {
        tables.set(schema.name, { schema: requireTable(tables, schema.name).schema, rows: [] });
      },
      insert: async (schema, rows) => {
        write(schema, rows, false);
      },
      upsert: async (schema, rows) => {
        write(schema, rows, true);
      },
      writeState: async (pipeline, state) => {
        states.set(pipeline, state);
      },
      commit: async () => {
        committed = { tables, states };
        finish();
      },
      rollback: async () => {
        finish();
      },
    };
  };

  return {
    name: "memory",
    connect: async () => ({
      readState: async (pipeline) => committed.states.get(pipeline),
      begin: async () => begin(),
      close: async () => {},
    }),
    tables: () => [...committed.tables.values()].map(({ schema }) => schema),
    rows: (table) => {
      const stored = requireTable(committed.tables, table);

      return stored.rows.map((row) =>
        Object.fromEntries(stored.schema.columns.map(({ name }) => [name, row[name] ?? null])),
      );
    },
  };
};
