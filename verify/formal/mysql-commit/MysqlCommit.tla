---- MODULE MysqlCommit ----
EXTENDS Naturals

CONSTANTS Runs, Choices, Existing, Variant

VARIABLES cols, data, version, stateTable, expect, landed, lostUpdate,
          holder, sess, waitFor, txn, pending, stage, net, reply, w

vars == <<cols, data, version, stateTable, expect, landed, lostUpdate,
          holder, sess, waitFor, txn, pending, stage, net, reply, w>>

stored == <<data, version, expect, landed, lostUpdate>>

Is(variant) == Variant = variant

Keys == {"a", "b"}
NoTx == 0
OldTx == 9
None == 0
Locks == {"setup", "table"}
Terminal == {"done", "killed"}
NoEffect == [clear |-> FALSE, keys |-> {}, state |-> FALSE]
NoStage == [exists |-> FALSE, cols |-> {}, keys |-> {}]

Workloads ==
  <<[replace |-> FALSE, keys |-> {"a"}, extraFor |-> {}],
    [replace |-> FALSE, keys |-> {"b"}, extraFor |-> {}],
    [replace |-> TRUE, keys |-> {}, extraFor |-> {}],
    [replace |-> TRUE, keys |-> {"a", "b"}, extraFor |-> {"b"}]>>

Fresh(load) ==
  [replace |-> load.replace, keys |-> load.keys, extraFor |-> load.extraFor,
   pc |-> "setupWait", claimedVersion |-> 0, changes |-> {}, ensured |-> {},
   sent |-> {}, cancelled |-> FALSE, ambiguous |-> FALSE, reported |-> "none"]

Init ==
  /\ \E existing \in Existing :
       /\ cols = IF existing THEN {"id"} ELSE {}
       /\ data = [k \in Keys |-> IF existing /\ k = "a" THEN OldTx ELSE NoTx]
       /\ expect = data
       /\ version = IF existing THEN 1 ELSE 0
       /\ stateTable = existing
  /\ landed = {}
  /\ lostUpdate = FALSE
  /\ holder = [l \in Locks |-> None]
  /\ sess = [r \in Runs |-> "alive"]
  /\ waitFor = [r \in Runs |-> "setup"]
  /\ txn = [r \in Runs |-> FALSE]
  /\ pending = [r \in Runs |-> NoEffect]
  /\ stage = [r \in Runs |-> NoStage]
  /\ net = {}
  /\ reply = [r \in Runs |-> "none"]
  /\ \E pick \in [Runs -> Choices] :
       /\ \A a, b \in Runs : a < b => pick[a] <= pick[b]
       /\ w = [r \in Runs |-> Fresh(Workloads[pick[r]])]

Merge(rec, changes) == [k \in DOMAIN rec |-> IF k \in DOMAIN changes THEN changes[k] ELSE rec[k]]
Update(r, changes) == w' = [w EXCEPT ![r] = Merge(w[r], changes)]

Release(r) == [l \in Locks |-> IF holder[l] = r THEN None ELSE holder[l]]

Apply(r, eff) ==
  /\ data' = [k \in Keys |-> IF k \in eff.keys THEN r ELSE IF eff.clear THEN NoTx ELSE data[k]]
  /\ IF eff.state
       THEN /\ version' = version + 1
            /\ landed' = landed \cup {r}
            /\ lostUpdate' = (lostUpdate \/ w[r].claimedVersion # version)
            /\ expect' = [k \in Keys |-> IF k \in w[r].keys THEN r
                                         ELSE IF w[r].replace THEN NoTx ELSE expect[k]]
       ELSE UNCHANGED <<version, landed, lostUpdate, expect>>

Exec(r, eff) ==
  IF txn[r]
    THEN /\ pending' = [pending EXCEPT ![r] =
                          [clear |-> @.clear \/ eff.clear,
                           keys |-> IF eff.clear THEN eff.keys ELSE @.keys \cup eff.keys,
                           state |-> @.state \/ eff.state]]
         /\ UNCHANGED stored
    ELSE /\ Apply(r, eff)
         /\ UNCHANGED pending

ImplicitCommit(r) ==
  IF txn[r]
    THEN /\ Apply(r, pending[r])
         /\ txn' = [txn EXCEPT ![r] = FALSE]
         /\ pending' = [pending EXCEPT ![r] = NoEffect]
    ELSE UNCHANGED <<stored, txn, pending>>

Grant(r) ==
  /\ waitFor[r] \in Locks
  /\ holder[waitFor[r]] \in {None, r}
  /\ holder' = [holder EXCEPT ![waitFor[r]] = r]
  /\ waitFor' = [waitFor EXCEPT ![r] = "none"]
  /\ UNCHANGED <<cols, stored, stateTable, sess, txn, pending, stage, net, reply, w>>

SetupGranted(r) ==
  /\ w[r].pc = "setupWait"
  /\ waitFor[r] = "none"
  /\ stateTable' = TRUE
  /\ Update(r, [pc |-> "setupUnlock"])
  /\ UNCHANGED <<cols, stored, holder, sess, waitFor, txn, pending, stage, net, reply>>

SetupUnlock(r) ==
  /\ w[r].pc = "setupUnlock"
  /\ holder' = [holder EXCEPT !["setup"] = None]
  /\ IF Is("no-table-lock")
       THEN /\ Update(r, [pc |-> "claim"])
            /\ UNCHANGED waitFor
       ELSE /\ Update(r, [pc |-> "waitLock"])
            /\ waitFor' = [waitFor EXCEPT ![r] = "table"]
  /\ UNCHANGED <<cols, stored, stateTable, sess, txn, pending, stage, net, reply>>

Claimed(r) ==
  /\ Update(r, [pc |-> "staging", claimedVersion |-> version, changes |-> {"table"}])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

Granted(r) ==
  /\ w[r].pc = "waitLock"
  /\ waitFor[r] = "none"
  /\ Claimed(r)

Claim(r) ==
  /\ w[r].pc = "claim"
  /\ Claimed(r)

Cancel(r) ==
  /\ w[r].pc = "waitLock"
  /\ IF Is("no-destroy-on-interrupt")
       THEN /\ Update(r, [pc |-> "closing", cancelled |-> TRUE])
            /\ UNCHANGED sess
       ELSE /\ Update(r, [pc |-> "done", cancelled |-> TRUE, reported |-> "failed"])
            /\ sess' = [sess EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<cols, stored, stateTable, holder, waitFor, txn, pending, stage, net, reply>>

Close(r) ==
  /\ w[r].pc = "closing"
  /\ waitFor[r] = "none"
  /\ Update(r, [pc |-> "done", reported |-> "failed"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

RecordColumn(r) ==
  /\ w[r].pc = "staging"
  /\ w[r].extraFor # {}
  /\ "extra" \notin w[r].changes
  /\ Update(r, [changes |-> w[r].changes \cup {"extra"}])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

StageCols(r) == IF "extra" \in w[r].changes THEN {"id", "extra"} ELSE {"id"}

StageBatch(r, k) ==
  /\ w[r].pc = "staging"
  /\ k \in w[r].keys \ w[r].sent
  /\ k \in w[r].extraFor => "extra" \in w[r].changes
  /\ (stage[r].exists /\ k \in w[r].extraFor) => "extra" \in stage[r].cols
  /\ IF Is("no-stage")
       THEN /\ cols # {}
            /\ Apply(r, [clear |-> FALSE, keys |-> {k}, state |-> FALSE])
            /\ UNCHANGED stage
       ELSE /\ stage' = [stage EXCEPT ![r] =
                           [exists |-> TRUE,
                            cols |-> IF @.exists THEN @.cols ELSE StageCols(r),
                            keys |-> @.keys \cup {k}]]
            /\ UNCHANGED stored
  /\ Update(r, [sent |-> w[r].sent \cup {k}])
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, txn, pending, net, reply>>

AlterStage(r) ==
  /\ w[r].pc = "staging"
  /\ stage[r].exists
  /\ "extra" \in w[r].changes
  /\ "extra" \notin stage[r].cols
  /\ w[r].extraFor \ w[r].sent # {}
  /\ stage' = [stage EXCEPT ![r].cols = @ \cup {"extra"}]
  /\ ImplicitCommit(r)
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, net, reply, w>>

AfterEnsure(r) ==
  IF ~Is("ddl-inside-move") THEN "start"
  ELSE IF w[r].sent # {} THEN "move" ELSE "state"

AfterDelete(r) ==
  IF Is("ddl-inside-move") THEN "ensure"
  ELSE IF w[r].sent # {} THEN "move" ELSE "state"

AfterState == IF Is("release-before-commit") THEN "earlyUnlock" ELSE "commit"

BeginCommit(r) ==
  /\ w[r].pc = "staging"
  /\ w[r].sent = w[r].keys
  /\ Update(r, [pc |-> IF Is("ddl-inside-move") THEN "start" ELSE "ensure"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

NextChange(r) == IF "table" \in w[r].changes \ w[r].ensured THEN "table" ELSE "extra"

Ensure(r) ==
  /\ w[r].pc = "ensure"
  /\ w[r].changes \ w[r].ensured # {}
  /\ LET c == NextChange(r)
         ddl == IF c = "table" THEN cols = {} ELSE "extra" \notin cols
         done == w[r].ensured \cup {c}
     IN /\ cols' = IF c = "table" THEN cols \cup {"id"} ELSE cols \cup {"extra"}
        /\ IF ddl THEN ImplicitCommit(r) ELSE UNCHANGED <<stored, txn, pending>>
        /\ Update(r, [ensured |-> done,
                      pc |-> IF done = w[r].changes THEN AfterEnsure(r) ELSE "ensure"])
  /\ UNCHANGED <<stateTable, holder, sess, waitFor, stage, net, reply>>

Start(r) ==
  /\ w[r].pc = "start"
  /\ txn' = [txn EXCEPT ![r] = TRUE]
  /\ Update(r, [pc |-> IF w[r].replace THEN "delete" ELSE AfterDelete(r)])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, pending, stage, net, reply>>

Delete(r) ==
  /\ w[r].pc = "delete"
  /\ cols # {}
  /\ Exec(r, [clear |-> TRUE, keys |-> {}, state |-> FALSE])
  /\ Update(r, [pc |-> AfterDelete(r)])
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, txn, stage, net, reply>>

Move(r) ==
  /\ w[r].pc = "move"
  /\ cols # {}
  /\ stage[r].cols \subseteq cols
  /\ Exec(r, [clear |-> FALSE, keys |-> stage[r].keys, state |-> FALSE])
  /\ Update(r, [pc |-> "state"])
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, txn, stage, net, reply>>

WriteState(r) ==
  /\ w[r].pc = "state"
  /\ stateTable
  /\ Exec(r, [clear |-> FALSE, keys |-> {}, state |-> TRUE])
  /\ Update(r, [pc |-> AfterState])
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, txn, stage, net, reply>>

EarlyUnlock(r) ==
  /\ w[r].pc = "earlyUnlock"
  /\ holder' = Release(r)
  /\ Update(r, [pc |-> "commit"])
  /\ UNCHANGED <<cols, stored, stateTable, sess, waitFor, txn, pending, stage, net, reply>>

SendCommit(r) ==
  /\ w[r].pc = "commit"
  /\ net' = net \cup {r}
  /\ Update(r, [pc |-> "waitCommit"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, reply>>

CommitRuns(r) ==
  /\ r \in net
  /\ net' = net \ {r}
  /\ IF txn[r] THEN Apply(r, pending[r]) ELSE UNCHANGED stored
  /\ txn' = [txn EXCEPT ![r] = FALSE]
  /\ pending' = [pending EXCEPT ![r] = NoEffect]
  /\ reply' = [reply EXCEPT ![r] = "ok"]
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, stage, w>>

ReplyArrives(r) ==
  /\ w[r].pc = "waitCommit"
  /\ reply[r] = "ok"
  /\ Update(r, [pc |-> "dropStage"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

DropStage(r) ==
  /\ w[r].pc = "dropStage"
  /\ stage' = [stage EXCEPT ![r] = NoStage]
  /\ Update(r, [pc |-> "unlock"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, net, reply>>

Unlock(r) ==
  /\ w[r].pc = "unlock"
  /\ holder' = Release(r)
  /\ Update(r, [pc |-> "done", reported |-> "ok"])
  /\ UNCHANGED <<cols, stored, stateTable, sess, waitFor, txn, pending, stage, net, reply>>

FailPoints == {"staging", "ensure", "start", "delete", "move", "state"}

Fail(r) ==
  /\ w[r].pc \in FailPoints
  /\ Update(r, [pc |-> "rollback"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

Rollback(r) ==
  /\ w[r].pc = "rollback"
  /\ txn' = [txn EXCEPT ![r] = FALSE]
  /\ pending' = [pending EXCEPT ![r] = NoEffect]
  /\ Update(r, [pc |-> "rollbackDropStage"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, stage, net, reply>>

RollbackDropStage(r) ==
  /\ w[r].pc = "rollbackDropStage"
  /\ stage' = [stage EXCEPT ![r] = NoStage]
  /\ Update(r, [pc |-> "rollbackUnlock"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, net, reply>>

RollbackUnlock(r) ==
  /\ w[r].pc = "rollbackUnlock"
  /\ holder' = Release(r)
  /\ Update(r, [pc |-> "done", reported |-> "failed"])
  /\ UNCHANGED <<cols, stored, stateTable, sess, waitFor, txn, pending, stage, net, reply>>

Kill(r) ==
  /\ w[r].pc \notin Terminal
  /\ Update(r, [pc |-> "killed"])
  /\ sess' = [sess EXCEPT ![r] = IF @ = "alive" THEN "gone" ELSE @]
  /\ UNCHANGED <<cols, stored, stateTable, holder, waitFor, txn, pending, stage, net, reply>>

Dropped(r) ==
  IF w[r].pc \in {"dropStage", "unlock"} THEN "ok"
  ELSE IF w[r].pc = "waitCommit" /\ Is("commit-error-ignored") THEN "ok"
  ELSE "failed"

ConnectionDrops(r) ==
  /\ w[r].pc \notin Terminal \cup {"closing"}
  /\ sess[r] = "alive"
  /\ sess' = [sess EXCEPT ![r] = "gone"]
  /\ Update(r, [pc |-> "done", reported |-> Dropped(r), ambiguous |-> w[r].pc = "waitCommit"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, waitFor, txn, pending, stage, net, reply>>

SessionEnds(r) ==
  /\ sess[r] = "gone"
  /\ sess' = [sess EXCEPT ![r] = "ended"]
  /\ holder' = Release(r)
  /\ waitFor' = [waitFor EXCEPT ![r] = "none"]
  /\ txn' = [txn EXCEPT ![r] = FALSE]
  /\ pending' = [pending EXCEPT ![r] = NoEffect]
  /\ stage' = [stage EXCEPT ![r] = NoStage]
  /\ net' = net \ {r}
  /\ UNCHANGED <<cols, stored, stateTable, reply, w>>

AllDone ==
  /\ \A r \in Runs : w[r].pc \in Terminal /\ sess[r] # "gone"
  /\ net = {}
  /\ UNCHANGED vars

Next ==
  \/ \E r \in Runs : Grant(r)
  \/ \E r \in Runs : SetupGranted(r)
  \/ \E r \in Runs : SetupUnlock(r)
  \/ \E r \in Runs : Granted(r)
  \/ \E r \in Runs : Claim(r)
  \/ \E r \in Runs : Cancel(r)
  \/ \E r \in Runs : Close(r)
  \/ \E r \in Runs : RecordColumn(r)
  \/ \E r \in Runs, k \in Keys : StageBatch(r, k)
  \/ \E r \in Runs : AlterStage(r)
  \/ \E r \in Runs : BeginCommit(r)
  \/ \E r \in Runs : Ensure(r)
  \/ \E r \in Runs : Start(r)
  \/ \E r \in Runs : Delete(r)
  \/ \E r \in Runs : Move(r)
  \/ \E r \in Runs : WriteState(r)
  \/ \E r \in Runs : EarlyUnlock(r)
  \/ \E r \in Runs : SendCommit(r)
  \/ \E r \in Runs : CommitRuns(r)
  \/ \E r \in Runs : ReplyArrives(r)
  \/ \E r \in Runs : DropStage(r)
  \/ \E r \in Runs : Unlock(r)
  \/ \E r \in Runs : Fail(r)
  \/ \E r \in Runs : Rollback(r)
  \/ \E r \in Runs : RollbackDropStage(r)
  \/ \E r \in Runs : RollbackUnlock(r)
  \/ \E r \in Runs : Kill(r)
  \/ \E r \in Runs : ConnectionDrops(r)
  \/ \E r \in Runs : SessionEnds(r)
  \/ AllDone

RowsAndStateTogether == data = expect

NoLostUpdate == ~lostUpdate

CancelledWaiterNeverHolds ==
  \A r \in Runs : (w[r].cancelled /\ sess[r] = "alive") => \A l \in Locks : holder[l] # r

HonestOutcome ==
  \A r \in Runs :
    /\ w[r].reported = "ok" => r \in landed
    /\ (w[r].reported = "failed" /\ ~w[r].ambiguous) => r \notin landed

====
