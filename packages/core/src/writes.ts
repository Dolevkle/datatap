export type PrimaryKey = string | ReadonlyArray<string>;

export type WriteOptions =
  | {
      readonly write?: "append" | "replace" | undefined;
      readonly primaryKey?: PrimaryKey | undefined;
    }
  | { readonly write: "merge"; readonly primaryKey: PrimaryKey };
