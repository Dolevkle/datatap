export type SourceValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | ReadonlyArray<SourceValue>
  | { readonly [key: string]: SourceValue };

export type SourceRow = Readonly<Record<string, SourceValue>>;
