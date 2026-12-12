export const LOAD_ID_COLUMN = "_datatap_load_id";

export const DELETED_COLUMN = "_datatap_deleted";

export const VERSION_COLUMN = "_datatap_version";

export const STAGE_ROW_COLUMN = "_datatap_stage_row";

export const RESERVED_COLUMNS: ReadonlySet<string> = new Set([
  LOAD_ID_COLUMN,
  DELETED_COLUMN,
  VERSION_COLUMN,
  STAGE_ROW_COLUMN,
]);
