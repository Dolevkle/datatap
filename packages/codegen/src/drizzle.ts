import type { DatabaseColumn, DatabaseSchema } from "@datatap/core";

import { DRIZZLE_DIALECTS, PRIMARY_KEY_BUILDER } from "./drizzle-mappings.ts";
import type { DialectMapping } from "./drizzle-mappings.ts";
import { claim, identifierFor, nameTables } from "./naming.ts";
import type { TableNames } from "./naming.ts";
import { literal, propertyAccess, propertyKey } from "./syntax.ts";

const DEFAULT_NAMESPACE = "public";

const renderColumn = (column: DatabaseColumn, dialect: DialectMapping, inlineKey: boolean) => {
  const { builder, options } = dialect.columns[column.type];
  const settings = options.length === 0 ? "" : `, { ${options.join(", ")} }`;
  const suffix = inlineKey ? ".primaryKey()" : "";

  return `  ${propertyKey(column.name)}: ${builder}(${literal(column.name)}${settings})${suffix},`;
};

const renderPrimaryKey = (keys: ReadonlyArray<DatabaseColumn>) => {
  const references = keys.map((key) => propertyAccess("table", key.name));

  return `, (table) => [${PRIMARY_KEY_BUILDER}({ columns: [${references.join(", ")}] })]`;
};

const renderTable = (
  { table, rowName }: TableNames,
  constName: string,
  builder: string,
  dialect: DialectMapping,
) => {
  const keys = table.columns.filter((column) => column.primaryKey);
  const columns = table.columns.map((column) =>
    renderColumn(column, dialect, keys.length === 1 && column.primaryKey),
  );
  const extras = keys.length > 1 ? renderPrimaryKey(keys) : "";

  const head = `export const ${constName} = ${builder}(${literal(table.name)}, {`;
  const declaration =
    columns.length === 0 ? [`${head}}${extras});`] : [head, ...columns, `}${extras});`];

  return [...declaration, "", `export type ${rowName} = typeof ${constName}.$inferSelect;`].join(
    "\n",
  );
};

const renderImport = (module: string, names: ReadonlyArray<string>) =>
  `import { ${names.join(", ")} } from ${literal(module)};`;

export const drizzleSchema = (schema: DatabaseSchema) => {
  if (schema.tables.length === 0) {
    return "export {};\n";
  }

  const dialect: DialectMapping = DRIZZLE_DIALECTS[schema.dialect];
  const columnBuilders = Object.values(dialect.columns).map(({ builder }) => builder);
  const used = new Set([
    ...columnBuilders,
    dialect.table,
    PRIMARY_KEY_BUILDER,
    ...(dialect.schema === undefined ? [] : [dialect.schema]),
  ]);
  const tables = nameTables(schema.tables, used);
  const constNames = tables.map(({ table }) => claim(used, identifierFor(table.name)));
  const namespace =
    dialect.schema !== undefined &&
    schema.namespace !== undefined &&
    schema.namespace !== DEFAULT_NAMESPACE
      ? {
          builder: dialect.schema,
          name: schema.namespace,
          variable: claim(used, identifierFor(schema.namespace)),
        }
      : undefined;
  const tableBuilder = namespace === undefined ? dialect.table : `${namespace.variable}.table`;
  const imported = [
    ...new Set([
      ...tables.flatMap(({ table }) =>
        table.columns.map((column) => dialect.columns[column.type].builder),
      ),
      ...(namespace === undefined ? [dialect.table] : [namespace.builder]),
      ...(tables.some(({ table }) => table.columns.filter((column) => column.primaryKey).length > 1)
        ? [PRIMARY_KEY_BUILDER]
        : []),
    ]),
  ].toSorted();
  const declaration =
    namespace === undefined
      ? []
      : [`const ${namespace.variable} = ${namespace.builder}(${literal(namespace.name)});`];
  const blocks = tables.map((names, index) =>
    renderTable(names, constNames[index] ?? names.rowName, tableBuilder, dialect),
  );

  return `${[renderImport(dialect.module, imported), ...declaration, ...blocks].join("\n\n")}\n`;
};
