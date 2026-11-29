import type { Resource } from "./resource.ts";
import { requireName } from "./schema/naming.ts";

export interface Source {
  readonly kind: "source";
  readonly name: string;
  readonly resources: ReadonlyArray<Resource>;
}

export const defineSource = (options: {
  readonly name: string;
  readonly resources: ReadonlyArray<Resource>;
}): Source => {
  const name = requireName("source", options.name);
  const names = new Set<string>();
  const tables = new Set<string>();

  for (const resource of options.resources) {
    if (names.has(resource.name)) {
      throw new TypeError(`Source "${name}" has more than one resource named "${resource.name}".`);
    }

    if (tables.has(resource.tableName)) {
      throw new TypeError(
        `Source "${name}" has more than one resource writing to table "${resource.tableName}".`,
      );
    }

    names.add(resource.name);
    tables.add(resource.tableName);
  }

  return { kind: "source", name, resources: [...options.resources] };
};
