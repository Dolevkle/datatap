/** One column name, or several for a composite key. */
export type PrimaryKey = string | ReadonlyArray<string>;

/**
 * How records meet existing rows. `append` (the default) inserts, `replace` empties the table first,
 * and `merge` upserts by `primaryKey`, which it requires.
 */
export type WriteOptions =
  | {
      readonly writeDisposition?: "append" | "replace" | undefined;
      readonly primaryKey?: PrimaryKey | undefined;
    }
  | { readonly writeDisposition: "merge"; readonly primaryKey: PrimaryKey };
