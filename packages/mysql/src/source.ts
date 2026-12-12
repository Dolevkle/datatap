import type { CursorValue, Resource, Writes } from "@datatap/core";
import { sqlSource } from "@datatap/sql";
import type { SourceRow } from "@datatap/sql";

import { classifyMysqlError } from "./failures.ts";
import type { MysqlOptions } from "./mysql.ts";
import { mysqlReader } from "./reader.ts";

export type MysqlTableOptions = Writes<SourceRow> & {
  readonly table?: string | undefined;
  readonly cursor?:
    | { readonly field: string; readonly start?: CursorValue | undefined }
    | undefined;
  readonly pageSize?: number | undefined;
};

export interface MysqlSource {
  readonly table: (name: string, options?: MysqlTableOptions) => Resource;
}

export const mysqlSource = (options: MysqlOptions): MysqlSource =>
  sqlSource({
    name: "mysql",
    reader: mysqlReader(options, options.database),
    classify: classifyMysqlError,
  });
