export type CursorValue = string | number;

type Depth = [never, 0, 1, 2, 3];

export type FieldPath<Row, Level extends number = 4> = [Level] extends [never]
  ? never
  : Row extends ReadonlyArray<unknown>
    ? never
    : Row extends object
      ? {
          [Key in keyof Row & string]:
            | Key
            | (NonNullable<Row[Key]> extends object
                ? `${Key}.${FieldPath<NonNullable<Row[Key]>, Depth[Level]>}`
                : never);
        }[keyof Row & string]
      : never;

type Unknown<Row> = [Row] extends [never] ? true : [keyof Row] extends [never] ? true : false;

type KnownKey<Row> = Unknown<Row> extends true ? string : keyof Row & string;

export type KnownPath<Row> = Unknown<Row> extends true ? string : FieldPath<Row>;

export type PrimaryKey<Row = object> = KnownKey<Row> | ReadonlyArray<KnownKey<Row>>;

export type Writes<Row = object> =
  | {
      readonly write?: "append" | "replace" | undefined;
      readonly primaryKey?: PrimaryKey<Row> | undefined;
      readonly deleted?: undefined;
    }
  | {
      readonly write: "merge";
      readonly primaryKey: PrimaryKey<Row>;
      readonly deleted?: ((row: Row) => boolean) | undefined;
    };
