export const title = "One SQL transaction, with another run on the same table";

const PHASE = {
  setup: "Connected, the driver's setup has not started",
  setupLock: "Setup: BEGIN done, asking for the setup lock",
  setupWork: "Setup: lock held, creating the state table",
  claim: "Begun, nothing open in the database",
  sqliteWait: "BEGIN IMMEDIATE is busy, retrying",
  postgresBegun: "BEGIN done, asking for the advisory lock",
  postgresWait: "Waiting for the advisory lock",
  duckdbWait: "Waiting for the in-process table lock",
  duckdbBeginning: "Table lock held, BEGIN TRANSACTION in flight",
  claimRead: "Open, reading the state row",
  work: "Open, writing rows and state",
  commit: "COMMIT in flight",
  commitRetry: "COMMIT is busy, retrying",
  release: "The engine rolls back",
};

const ENDED = {
  committed: "Committed, nothing left open",
  unknown: "Committed in the database, reported as failed, nothing left open",
  failed: "Rolled back, nothing left open",
};

export const state = (v) => (v.pc[1] === "done" ? ENDED[v.reported[1]] : PHASE[v.pc[1]]);

export const group = (v) =>
  v.pc[1] === "done"
    ? v.reported[1] === "failed"
      ? "rolledBack"
      : "committed"
    : v.phase[1] === "open"
      ? "open"
      : ["sqliteWait", "postgresWait", "duckdbWait"].includes(v.pc[1])
        ? "waiting"
        : "idle";

export const colors = {
  idle: "tan",
  waiting: "yellow",
  open: "blue",
  committed: "teal",
  rolledBack: "orange",
};

const STEP = {
  PostgresSetupBegins: "BEGIN",
  PostgresSetupLockGranted: "the setup lock is granted",
  PostgresSetupCommits: "the state table exists, COMMIT",
  PostgresSetupFails: "a statement fails or the signal fires, the connection is destroyed",
  DuckdbSetupTakesPermit: "takes the setup permit",
  DuckdbSetupWaitInterrupted: "the signal fires while it waits for the setup permit",
  DuckdbSetupEnds: "the state table exists, the permit is released",
  DuckdbSetupFails: "creating the state table fails, the permit is released",
  CommitLandsButReportsFailure: "COMMIT lands, but the connection reports a failure",
  WorkEndsBeforeClaim: "the source fails or the signal fires before the first batch",
  SqliteBeginImmediate: "BEGIN IMMEDIATE takes the write lock, the state table is ready",
  SqliteStateTableFails: "BEGIN IMMEDIATE, then the state table fails, ROLLBACK",
  SqliteBusy: "the other run holds the write lock",
  SqliteBusyTimeout: "busyTimeoutMs passes",
  SqliteWaitInterrupted: "the signal fires, nothing was opened",
  PostgresBegin: "BEGIN",
  PostgresLockGranted: "the advisory lock is granted",
  PostgresWaits: "the other run holds the advisory lock",
  PostgresLockFails: "the lock query fails, ROLLBACK",
  PostgresInterrupted: "the signal fires, the connection is destroyed",
  DuckdbTakesLock: "takes the table lock",
  DuckdbWaits: "the other run holds the table lock",
  DuckdbWaitInterrupted: "the signal fires, nothing was taken",
  DuckdbBegin: "BEGIN TRANSACTION",
  DuckdbBeginFails: "BEGIN TRANSACTION fails, the lock is released",
  ReadsStateRow: "the state row is read",
  StateReadEnds: "the read fails or the signal fires",
  WritesRowsAndState: "rows and state are written",
  WorkEnds: "a write fails or the signal fires",
  Commit: "COMMIT lands",
  SqliteCommitBusy: "a reader blocks COMMIT",
  SqliteCommitGivesUp: "busyTimeoutMs passes or the signal fires, still open",
  CommitFails: "COMMIT fails, the database ends the transaction",
};

export const step = (action, from) =>
  !action.endsWith("(1)")
    ? null
    : action === "Rollback(1)"
      ? from.phase[1] === "open"
        ? "ROLLBACK"
        : "nothing is open, nothing runs"
      : (STEP[action.slice(0, -3)] ?? null);
