import { Schema } from "effect";

import { quoteIdentifier, quoteString } from "./quoting.ts";

export const Marker = Schema.Struct({
  state: Schema.String,
  pending: Schema.optionalKey(
    Schema.Struct({
      stage: Schema.String,
      truncate: Schema.Boolean,
      rebuild: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

export type Marker = typeof Marker.Type;

export const MarkerJson = Schema.fromJsonString(Marker);

const encodeMarker = Schema.encodeSync(MarkerJson);

export const createMarker = (name: string, marker: Marker) =>
  `CREATE TABLE ${quoteIdentifier(name)} (marker UInt8) ENGINE = MergeTree ORDER BY tuple() COMMENT ${quoteString(encodeMarker(marker))}`;
