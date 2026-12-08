---- MODULE SqlTransaction ----
EXTENDS Naturals

CONSTANTS Runs, Driver, Transactions, Variant

VARIABLES lock, txn, committed, version, pc, phase, signal, snap, read, reported, early, setup,
          round

vars == <<lock, txn, committed, version, pc, phase, signal, snap, read, reported, early, setup,
          round>>

db == <<lock, txn, committed, version>>

Is(variant) == Variant = variant

Init ==
  /\ lock = 0
  /\ txn = [r \in Runs |-> FALSE]
  /\ committed = [r \in Runs |-> FALSE]
  /\ version = 0
  /\ pc = [r \in Runs |-> IF Driver = "sqlite" THEN "claim" ELSE "setup"]
  /\ phase = [r \in Runs |-> "idle"]
  /\ signal = [r \in Runs |-> FALSE]
  /\ snap = [r \in Runs |-> 0]
  /\ read = [r \in Runs |-> 0]
  /\ reported = [r \in Runs |-> "none"]
  /\ early = [r \in Runs |-> FALSE]
  /\ setup = 0
  /\ round = [r \in Runs |-> 1]

Goto(r, next) == pc' = [pc EXCEPT ![r] = next]

Ended(r) ==
  /\ txn' = [txn EXCEPT ![r] = FALSE]
  /\ lock' = IF lock = r THEN 0 ELSE lock
  /\ UNCHANGED <<committed, version>>

Landed(r) ==
  /\ txn' = [txn EXCEPT ![r] = FALSE]
  /\ lock' = IF lock = r THEN 0 ELSE lock
  /\ committed' = [committed EXCEPT ![r] = TRUE]
  /\ version' = version + 1

Opened(r) ==
  /\ phase' = [phase EXCEPT ![r] = "open"]
  /\ snap' = [snap EXCEPT ![r] = version]
  /\ Goto(r, "claimRead")

ToRelease(r) == Goto(r, "release") /\ UNCHANGED <<phase, signal, snap, read, reported, early, setup, round>>

SignalFires(r) ==
  /\ pc[r] \notin {"done", "release"}
  /\ ~signal[r]
  /\ signal' = [signal EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<db, pc, phase, snap, read, reported, early, setup, round>>

SetupEnds(r, next, report) ==
  /\ Goto(r, next)
  /\ reported' = [reported EXCEPT ![r] = report]
  /\ UNCHANGED <<lock, committed, version, phase, signal, snap, read, early, round>>

PostgresSetupBegins(r) ==
  /\ Driver = "postgres"
  /\ pc[r] = "setup"
  /\ txn' = [txn EXCEPT ![r] = TRUE]
  /\ setup' = setup
  /\ SetupEnds(r, "setupLock", "none")

PostgresSetupLockGranted(r) ==
  /\ pc[r] = "setupLock"
  /\ setup = 0
  /\ setup' = r
  /\ txn' = txn
  /\ SetupEnds(r, "setupWork", "none")

PostgresSetupCommits(r) ==
  /\ Driver = "postgres"
  /\ pc[r] = "setupWork"
  /\ txn' = [txn EXCEPT ![r] = FALSE]
  /\ setup' = 0
  /\ SetupEnds(r, "claim", "none")

PostgresSetupFails(r) ==
  /\ pc[r] \in {"setupLock", "setupWork"}
  /\ Driver = "postgres"
  /\ IF Is("postgres-keep-connection-after-failed-setup")
       THEN UNCHANGED <<txn, setup>>
       ELSE txn' = [txn EXCEPT ![r] = FALSE] /\ setup' = IF setup = r THEN 0 ELSE setup
  /\ SetupEnds(r, "done", "failed")

DuckdbSetupTakesPermit(r) ==
  /\ Driver = "duckdb"
  /\ pc[r] = "setup"
  /\ setup = 0
  /\ setup' = r
  /\ txn' = txn
  /\ SetupEnds(r, "setupWork", "none")

DuckdbSetupWaitInterrupted(r) ==
  /\ Driver = "duckdb"
  /\ pc[r] = "setup"
  /\ signal[r]
  /\ UNCHANGED <<txn, setup>>
  /\ SetupEnds(r, "done", "failed")

DuckdbSetupEnds(r) ==
  /\ Driver = "duckdb"
  /\ pc[r] = "setupWork"
  /\ setup' = 0
  /\ txn' = txn
  /\ SetupEnds(r, "claim", "none")

DuckdbSetupFails(r) ==
  /\ Driver = "duckdb"
  /\ pc[r] = "setupWork"
  /\ setup' = IF Is("duckdb-keep-setup-permit-on-failure") THEN setup ELSE 0
  /\ txn' = txn
  /\ SetupEnds(r, "done", "failed")

NextTransaction(r) ==
  /\ pc[r] = "done"
  /\ reported[r] = "committed"
  /\ round[r] < Transactions
  /\ round' = [round EXCEPT ![r] = round[r] + 1]
  /\ Goto(r, "claim")
  /\ phase' = [phase EXCEPT ![r] = "idle"]
  /\ reported' = [reported EXCEPT ![r] = "none"]
  /\ committed' = [committed EXCEPT ![r] = FALSE]
  /\ early' = [early EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<lock, txn, version, signal, snap, read, setup>>

WorkEndsBeforeClaim(r) ==
  /\ pc[r] = "claim"
  /\ ToRelease(r)
  /\ UNCHANGED db

SqliteBeginImmediate(r) ==
  /\ Driver = "sqlite"
  /\ pc[r] \in {"claim", "sqliteWait"}
  /\ lock = 0
  /\ lock' = r
  /\ txn' = [txn EXCEPT ![r] = TRUE]
  /\ Opened(r)
  /\ UNCHANGED <<committed, version, signal, read, reported, early, setup, round>>

SqliteStateTableFails(r) ==
  /\ Driver = "sqlite"
  /\ pc[r] \in {"claim", "sqliteWait"}
  /\ lock = 0
  /\ IF Is("sqlite-no-rollback-on-failed-open")
       THEN lock' = r /\ txn' = [txn EXCEPT ![r] = TRUE] /\ UNCHANGED <<committed, version>>
       ELSE UNCHANGED db
  /\ ToRelease(r)

SqliteBusy(r) ==
  /\ Driver = "sqlite"
  /\ pc[r] = "claim"
  /\ lock # 0
  /\ Goto(r, "sqliteWait")
  /\ UNCHANGED <<db, phase, signal, snap, read, reported, early, setup, round>>

SqliteBusyTimeout(r) ==
  /\ pc[r] = "sqliteWait"
  /\ lock # 0
  /\ ToRelease(r)
  /\ UNCHANGED db

SqliteWaitInterrupted(r) ==
  /\ pc[r] = "sqliteWait"
  /\ signal[r]
  /\ ToRelease(r)
  /\ UNCHANGED db

PostgresBegin(r) ==
  /\ Driver = "postgres"
  /\ pc[r] = "claim"
  /\ txn' = [txn EXCEPT ![r] = TRUE]
  /\ Goto(r, "postgresBegun")
  /\ UNCHANGED <<lock, committed, version, phase, signal, snap, read, reported, early, setup, round>>

PostgresLockGranted(r) ==
  /\ pc[r] \in {"postgresBegun", "postgresWait"}
  /\ lock = 0
  /\ lock' = r
  /\ Opened(r)
  /\ UNCHANGED <<txn, committed, version, signal, read, reported, early, setup, round>>

PostgresWaits(r) ==
  /\ pc[r] = "postgresBegun"
  /\ lock # 0
  /\ Goto(r, "postgresWait")
  /\ UNCHANGED <<db, phase, signal, snap, read, reported, early, setup, round>>

PostgresLockFails(r) ==
  /\ pc[r] \in {"postgresBegun", "postgresWait"}
  /\ Ended(r)
  /\ ToRelease(r)

PostgresInterrupted(r) ==
  /\ pc[r] \in {"postgresBegun", "postgresWait"}
  /\ signal[r]
  /\ IF Is("postgres-no-destroy-on-interrupt") /\ pc[r] = "postgresWait"
       THEN /\ Goto(r, "postgresRollbackQueued")
            /\ UNCHANGED <<db, phase, signal, snap, read, reported, early, setup, round>>
       ELSE Ended(r) /\ ToRelease(r)

PostgresQueuedRollbackRuns(r) ==
  /\ pc[r] = "postgresRollbackQueued"
  /\ lock = 0
  /\ Ended(r)
  /\ ToRelease(r)

DuckdbBeginsBeforeLock(r) ==
  /\ Driver = "duckdb"
  /\ Is("duckdb-begin-before-lock")
  /\ pc[r] = "claim"
  /\ txn' = [txn EXCEPT ![r] = TRUE]
  /\ snap' = [snap EXCEPT ![r] = version]
  /\ Goto(r, "duckdbWait")
  /\ UNCHANGED <<lock, committed, version, phase, signal, read, reported, early, setup, round>>

DuckdbTakesLock(r) ==
  /\ Driver = "duckdb"
  /\ lock = 0
  /\ lock' = r
  /\ IF Is("duckdb-begin-before-lock")
       THEN /\ pc[r] = "duckdbWait"
            /\ phase' = [phase EXCEPT ![r] = "open"]
            /\ Goto(r, "claimRead")
       ELSE /\ pc[r] \in {"claim", "duckdbWait"}
            /\ phase' = phase
            /\ Goto(r, "duckdbBeginning")
  /\ UNCHANGED <<txn, committed, version, signal, snap, read, reported, early, setup, round>>

DuckdbWaits(r) ==
  /\ Driver = "duckdb"
  /\ ~Is("duckdb-begin-before-lock")
  /\ pc[r] = "claim"
  /\ lock # 0
  /\ Goto(r, "duckdbWait")
  /\ UNCHANGED <<db, phase, signal, snap, read, reported, early, setup, round>>

DuckdbWaitInterrupted(r) ==
  /\ pc[r] = "duckdbWait"
  /\ signal[r]
  /\ Ended(r)
  /\ ToRelease(r)

EngineRollsBackEarly(r) ==
  /\ Is("rollback-without-settling")
  /\ pc[r] = "duckdbBeginning"
  /\ signal[r]
  /\ ~early[r]
  /\ early' = [early EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<db, pc, phase, signal, snap, read, reported, setup, round>>

DuckdbBegin(r) ==
  /\ pc[r] = "duckdbBeginning"
  /\ txn' = [txn EXCEPT ![r] = TRUE]
  /\ phase' = [phase EXCEPT ![r] = "open"]
  /\ snap' = [snap EXCEPT ![r] = version]
  /\ Goto(r, IF early[r] THEN "done" ELSE "claimRead")
  /\ UNCHANGED <<lock, committed, version, signal, read, reported, early, setup, round>>

DuckdbBeginFails(r) ==
  /\ pc[r] = "duckdbBeginning"
  /\ IF Is("duckdb-keep-lock-on-failed-begin") THEN UNCHANGED db ELSE Ended(r)
  /\ Goto(r, IF early[r] THEN "done" ELSE "release")
  /\ UNCHANGED <<phase, signal, snap, read, reported, early, setup, round>>

ReadsStateRow(r) ==
  /\ pc[r] = "claimRead"
  /\ read' = [read EXCEPT ![r] = IF Driver = "duckdb" THEN snap[r] ELSE version]
  /\ Goto(r, "work")
  /\ UNCHANGED <<db, phase, signal, snap, reported, early, setup, round>>

StateReadEnds(r) ==
  /\ pc[r] = "claimRead"
  /\ ToRelease(r)
  /\ UNCHANGED db

WritesRowsAndState(r) ==
  /\ pc[r] = "work"
  /\ Goto(r, "commit")
  /\ UNCHANGED <<db, phase, signal, snap, read, reported, early, setup, round>>

WorkEnds(r) ==
  /\ pc[r] = "work"
  /\ ToRelease(r)
  /\ UNCHANGED db

Commit(r) ==
  /\ pc[r] \in {"commit", "commitRetry"}
  /\ Landed(r)
  /\ phase' = [phase EXCEPT ![r] = "closed"]
  /\ reported' = [reported EXCEPT ![r] = "committed"]
  /\ Goto(r, "done")
  /\ UNCHANGED <<signal, snap, read, early, setup, round>>

FailedPhase(r) ==
  [phase EXCEPT ![r] = IF Is("commit-closes-before-driver-commit") THEN "closed" ELSE "open"]

SqliteCommitBusy(r) ==
  /\ Driver = "sqlite"
  /\ pc[r] = "commit"
  /\ Goto(r, "commitRetry")
  /\ UNCHANGED <<db, phase, signal, snap, read, reported, early, setup, round>>

SqliteCommitGivesUp(r) ==
  /\ pc[r] = "commitRetry"
  /\ phase' = FailedPhase(r)
  /\ Goto(r, "release")
  /\ UNCHANGED <<db, signal, snap, read, reported, early, setup, round>>

CommitFails(r) ==
  /\ Driver # "sqlite"
  /\ pc[r] = "commit"
  /\ Ended(r)
  /\ phase' = FailedPhase(r)
  /\ Goto(r, "release")
  /\ UNCHANGED <<signal, snap, read, reported, early, setup, round>>

CommitLandsButReportsFailure(r) ==
  /\ Driver = "postgres"
  /\ pc[r] = "commit"
  /\ Landed(r)
  /\ phase' = FailedPhase(r)
  /\ reported' = [reported EXCEPT ![r] = "unknown"]
  /\ Goto(r, "release")
  /\ UNCHANGED <<signal, snap, read, early, setup, round>>

CommitAbandonedWhileItLands(r) ==
  /\ Is("interruptible-commit")
  /\ Driver # "sqlite"
  /\ pc[r] = "commit"
  /\ signal[r]
  /\ Landed(r)
  /\ ToRelease(r)

Rollback(r) ==
  /\ pc[r] = "release"
  /\ IF phase[r] = "open"
       THEN Ended(r) /\ phase' = [phase EXCEPT ![r] = "closed"]
       ELSE UNCHANGED <<db, phase>>
  /\ reported' = [reported EXCEPT ![r] = IF reported[r] = "unknown" THEN "unknown" ELSE "failed"]
  /\ Goto(r, "done")
  /\ UNCHANGED <<signal, snap, read, early, setup, round>>

Step(r) ==
  \/ PostgresSetupBegins(r)
  \/ PostgresSetupLockGranted(r)
  \/ PostgresSetupCommits(r)
  \/ PostgresSetupFails(r)
  \/ DuckdbSetupTakesPermit(r)
  \/ DuckdbSetupWaitInterrupted(r)
  \/ DuckdbSetupEnds(r)
  \/ DuckdbSetupFails(r)
  \/ NextTransaction(r)
  \/ CommitLandsButReportsFailure(r)
  \/ WorkEndsBeforeClaim(r)
  \/ SqliteBeginImmediate(r)
  \/ SqliteStateTableFails(r)
  \/ SqliteBusy(r)
  \/ SqliteBusyTimeout(r)
  \/ SqliteWaitInterrupted(r)
  \/ PostgresBegin(r)
  \/ PostgresLockGranted(r)
  \/ PostgresWaits(r)
  \/ PostgresLockFails(r)
  \/ PostgresInterrupted(r)
  \/ PostgresQueuedRollbackRuns(r)
  \/ DuckdbBeginsBeforeLock(r)
  \/ DuckdbTakesLock(r)
  \/ DuckdbWaits(r)
  \/ DuckdbWaitInterrupted(r)
  \/ EngineRollsBackEarly(r)
  \/ DuckdbBegin(r)
  \/ DuckdbBeginFails(r)
  \/ ReadsStateRow(r)
  \/ StateReadEnds(r)
  \/ WritesRowsAndState(r)
  \/ WorkEnds(r)
  \/ Commit(r)
  \/ SqliteCommitBusy(r)
  \/ SqliteCommitGivesUp(r)
  \/ CommitFails(r)
  \/ CommitAbandonedWhileItLands(r)
  \/ Rollback(r)

AllDone ==
  /\ \A r \in Runs : pc[r] = "done" /\ (reported[r] # "committed" \/ round[r] = Transactions)
  /\ UNCHANGED vars

Next ==
  \/ \E r \in Runs : SignalFires(r)
  \/ \E r \in Runs : PostgresSetupBegins(r)
  \/ \E r \in Runs : PostgresSetupLockGranted(r)
  \/ \E r \in Runs : PostgresSetupCommits(r)
  \/ \E r \in Runs : PostgresSetupFails(r)
  \/ \E r \in Runs : DuckdbSetupTakesPermit(r)
  \/ \E r \in Runs : DuckdbSetupWaitInterrupted(r)
  \/ \E r \in Runs : DuckdbSetupEnds(r)
  \/ \E r \in Runs : DuckdbSetupFails(r)
  \/ \E r \in Runs : NextTransaction(r)
  \/ \E r \in Runs : CommitLandsButReportsFailure(r)
  \/ \E r \in Runs : WorkEndsBeforeClaim(r)
  \/ \E r \in Runs : SqliteBeginImmediate(r)
  \/ \E r \in Runs : SqliteStateTableFails(r)
  \/ \E r \in Runs : SqliteBusy(r)
  \/ \E r \in Runs : SqliteBusyTimeout(r)
  \/ \E r \in Runs : SqliteWaitInterrupted(r)
  \/ \E r \in Runs : PostgresBegin(r)
  \/ \E r \in Runs : PostgresLockGranted(r)
  \/ \E r \in Runs : PostgresWaits(r)
  \/ \E r \in Runs : PostgresLockFails(r)
  \/ \E r \in Runs : PostgresInterrupted(r)
  \/ \E r \in Runs : PostgresQueuedRollbackRuns(r)
  \/ \E r \in Runs : DuckdbBeginsBeforeLock(r)
  \/ \E r \in Runs : DuckdbTakesLock(r)
  \/ \E r \in Runs : DuckdbWaits(r)
  \/ \E r \in Runs : DuckdbWaitInterrupted(r)
  \/ \E r \in Runs : EngineRollsBackEarly(r)
  \/ \E r \in Runs : DuckdbBegin(r)
  \/ \E r \in Runs : DuckdbBeginFails(r)
  \/ \E r \in Runs : ReadsStateRow(r)
  \/ \E r \in Runs : StateReadEnds(r)
  \/ \E r \in Runs : WritesRowsAndState(r)
  \/ \E r \in Runs : WorkEnds(r)
  \/ \E r \in Runs : Commit(r)
  \/ \E r \in Runs : SqliteCommitBusy(r)
  \/ \E r \in Runs : SqliteCommitGivesUp(r)
  \/ \E r \in Runs : CommitFails(r)
  \/ \E r \in Runs : CommitAbandonedWhileItLands(r)
  \/ \E r \in Runs : Rollback(r)
  \/ AllDone

NoLeakedTransaction == \A r \in Runs : pc[r] = "done" => ~txn[r]

NoLeakedLock == \A r \in Runs : pc[r] = "done" => lock # r /\ setup # r

CommitReportedHonestly ==
  \A r \in Runs :
    pc[r] \in {"done", "release"} =>
      reported[r] = "unknown" \/ (committed[r] <=> reported[r] = "committed")

ClaimReadsLatestCommit ==
  \A r \in Runs : pc[r] \in {"work", "commit", "commitRetry"} => read[r] = version

CancelledRunNotBlocked == \A r \in Runs : (signal[r] /\ pc[r] # "done") => ENABLED Step(r)

ChartBound == \A r \in Runs : r # 1 => ~signal[r] /\ reported[r] \notin {"failed", "unknown"}

====
