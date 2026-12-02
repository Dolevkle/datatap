export interface ParentOptions {
  readonly resource: string;
  readonly include?: ReadonlyArray<string> | undefined;
}

const PLACEHOLDER = /\{([^{}]+)\}/g;

export const placeholdersOf = (path: string) =>
  [...path.matchAll(PLACEHOLDER)].map(([, field = ""]) => field);
