const STATE_PREFIX = "_datatap_state__";

const STAGE_PREFIX = "_datatap_stage__";

const MARKER_SUFFIX = /^([1-9]\d*)$/;

const STAGE_SUFFIX = /^([1-9]\d*)__([0-9a-f]{12})$/;

const markerPrefix = (table: string) => `${STATE_PREFIX}${table}__v`;

const stagePrefix = (table: string) => `${STAGE_PREFIX}${table}__v`;

export const listPrefixes = (table: string) => ({
  marker: markerPrefix(table),
  stage: stagePrefix(table),
});

export const markerName = (table: string, version: number) => `${markerPrefix(table)}${version}`;

export const stageName = (table: string, version: number, transaction: string) =>
  `${stagePrefix(table)}${version}__${transaction}`;

export type ObjectName =
  | { readonly kind: "marker"; readonly version: number }
  | { readonly kind: "stage"; readonly version: number };

export const parseObjectName = (table: string, name: string): ObjectName | undefined => {
  const marker = markerPrefix(table);
  const stage = stagePrefix(table);

  if (name.startsWith(marker)) {
    const version = MARKER_SUFFIX.exec(name.slice(marker.length))?.[1];

    return version === undefined ? undefined : { kind: "marker", version: Number(version) };
  }

  if (name.startsWith(stage)) {
    const version = STAGE_SUFFIX.exec(name.slice(stage.length))?.[1];

    return version === undefined ? undefined : { kind: "stage", version: Number(version) };
  }

  return undefined;
};
