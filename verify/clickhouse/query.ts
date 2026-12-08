import type { ClickHouseClient } from "@clickhouse/client";

import { isObject } from "../read.ts";

export const quoted = (name: string) => `\`${name}\``;

const asRows = (value: unknown): ReadonlyArray<object> =>
  Array.isArray(value) ? value.filter(isObject) : [];

export const select = async (
  client: ClickHouseClient,
  query: string,
  parameters: Readonly<Record<string, string>> = {},
) => {
  const result = await client.query({
    query,
    query_params: parameters,
    format: "JSONEachRow",
    clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
  });

  return asRows(await result.json());
};
