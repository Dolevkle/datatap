---- MODULE RedisCommit ----
EXTENDS Naturals, FiniteSets

CONSTANTS Writers, Choices, Existing, Variant

VARIABLES version, lastTx, data, index, stage, net, reply, applied, badPromote, lostUpdate, w

vars == <<version, lastTx, data, index, stage, net, reply, applied, badPromote, lostUpdate, w>>

server == <<version, lastTx, data, index, applied, badPromote, lostUpdate>>

Is(variant) == Variant = variant

Keys == {"a", "b"}
NoTx == 0
OldTx == 9
Attempts == {1, 2}
Terminal == {"done", "aborted", "killed"}

Workloads ==
  <<[replace |-> FALSE, keys |-> {"a"}], [replace |-> FALSE, keys |-> {"b"}],
    [replace |-> TRUE, keys |-> {}], [replace |-> TRUE, keys |-> {"b"}]>>

Fresh(load) ==
  [replace |-> load.replace, keys |-> load.keys, pc |-> "init", stateVersion |-> 0,
   claimedVersion |-> 0, truncates |-> FALSE, sent |-> {}, attempt |-> 0, reported |-> "none"]

Init ==
  /\ \E existing \in Existing :
       /\ version = IF existing THEN 1 ELSE 0
       /\ data = [k \in Keys |-> IF existing /\ k = "a" THEN OldTx ELSE NoTx]
       /\ index = IF existing THEN {"a"} ELSE {}
  /\ lastTx = NoTx
  /\ stage = [f \in Writers |-> {}]
  /\ net = {}
  /\ reply = [c \in Writers \X Attempts |-> "none"]
  /\ applied = {}
  /\ badPromote = FALSE
  /\ lostUpdate = FALSE
  /\ \E pick \in [Writers -> Choices] :
       /\ \A a, b \in Writers : a < b => pick[a] <= pick[b]
       /\ w = [f \in Writers |-> Fresh(Workloads[pick[f]])]

Merge(r, changes) == [k \in DOMAIN r |-> IF k \in DOMAIN changes THEN changes[k] ELSE r[k]]
Update(f, changes) == w' = [w EXCEPT ![f] = Merge(w[f], changes)]

Claim(f) ==
  /\ w[f].pc = "init"
  /\ ~Is("claim-two-reads")
  /\ Update(f, [stateVersion |-> version, claimedVersion |-> version,
                truncates |-> w[f].replace /\ version # 0, pc |-> "staging"])
  /\ UNCHANGED <<server, stage, net, reply>>

ClaimState(f) ==
  /\ w[f].pc = "init"
  /\ Is("claim-two-reads")
  /\ Update(f, [stateVersion |-> version, truncates |-> w[f].replace /\ version # 0,
                pc |-> "claimVersion"])
  /\ UNCHANGED <<server, stage, net, reply>>

ClaimVersion(f) ==
  /\ w[f].pc = "claimVersion"
  /\ Update(f, [claimedVersion |-> version, pc |-> "staging"])
  /\ UNCHANGED <<server, stage, net, reply>>

StageBatch(f, k) ==
  /\ w[f].pc = "staging"
  /\ k \in w[f].keys \ w[f].sent
  /\ IF Is("promote-outside-script")
       THEN /\ data' = [data EXCEPT ![k] = f]
            /\ index' = index \cup {k}
            /\ UNCHANGED stage
       ELSE /\ stage' = [stage EXCEPT ![f] = @ \cup {k}]
            /\ UNCHANGED <<data, index>>
  /\ Update(f, [sent |-> w[f].sent \cup {k}])
  /\ UNCHANGED <<version, lastTx, net, reply, applied, badPromote, lostUpdate>>

StageExpires(f) ==
  /\ stage[f] # {}
  /\ stage' = [stage EXCEPT ![f] = {}]
  /\ UNCHANGED <<server, net, reply, w>>

Rollback(f) ==
  /\ w[f].pc = "staging"
  /\ stage' = [stage EXCEPT ![f] = {}]
  /\ Update(f, [pc |-> "aborted"])
  /\ UNCHANGED <<server, net, reply>>

RollbackFails(f) ==
  /\ w[f].pc = "staging"
  /\ Update(f, [pc |-> "aborted"])
  /\ UNCHANGED <<server, stage, net, reply>>

Kill(f) ==
  /\ w[f].pc \notin Terminal \cup {"init"}
  /\ Update(f, [pc |-> "killed"])
  /\ UNCHANGED <<server, stage, net, reply>>

SendCommit(f) ==
  /\ w[f].pc = "staging"
  /\ w[f].sent = w[f].keys
  /\ net' = net \cup {<<f, 1>>}
  /\ Update(f, [pc |-> "waiting", attempt |-> 1])
  /\ UNCHANGED <<server, stage, reply>>

Result(f) ==
  IF ~Is("resend-without-tx-check") /\ lastTx = f THEN "ok"
  ELSE IF ~Is("no-version-check") /\ version # w[f].claimedVersion THEN "conflict"
  ELSE IF ~Is("no-count-check") /\ Cardinality(stage[f]) # Cardinality(w[f].sent) THEN "stage-lost"
  ELSE "applied"

Applies(f) ==
  LET written == stage[f]
      clears == w[f].truncates /\ ~Is("replace-keeps-old")
      after == [k \in Keys |-> IF k \in written THEN f
                               ELSE IF clears /\ k \in index THEN NoTx ELSE data[k]]
  IN /\ data' = after
     /\ index' = IF clears THEN written ELSE index \cup written
     /\ version' = version + 1
     /\ lastTx' = f
     /\ stage' = [stage EXCEPT ![f] = {}]
     /\ applied' = applied \cup {f}
     /\ badPromote' = (badPromote \/ written # w[f].sent
                        \/ (w[f].truncates /\ \E k \in Keys \ written : after[k] # NoTx))
     /\ lostUpdate' = (lostUpdate \/ w[f].stateVersion # version)

ScriptRuns(f, n) ==
  /\ <<f, n>> \in net
  /\ net' = net \ {<<f, n>>}
  /\ reply' = [reply EXCEPT ![<<f, n>>] = IF Result(f) = "applied" THEN "ok" ELSE Result(f)]
  /\ IF Result(f) = "applied" THEN Applies(f) ELSE UNCHANGED <<server, stage>>
  /\ UNCHANGED w

Report(f, result) ==
  IF result = "conflict" /\ w[f].attempt = 2 /\ ~Is("resend-conflict-reported-as-conflict")
    THEN "undecided"
    ELSE result

ReplyArrives(f, cleaned) ==
  /\ w[f].pc = "waiting"
  /\ reply[<<f, w[f].attempt>>] # "none"
  /\ LET result == reply[<<f, w[f].attempt>>] IN
       /\ Update(f, [pc |-> "done", reported |-> Report(f, result)])
       /\ stage' = IF result # "ok" /\ cleaned THEN [stage EXCEPT ![f] = {}] ELSE stage
  /\ UNCHANGED <<server, net, reply>>

ConnectionError(f) ==
  /\ w[f].pc = "waiting"
  /\ w[f].attempt = 1
  /\ Update(f, [pc |-> "resend"])
  /\ UNCHANGED <<server, stage, net, reply>>

GiveUp(f, cleaned) ==
  /\ w[f].pc = "waiting"
  /\ w[f].attempt = 2
  /\ Update(f, [pc |-> "done", reported |-> "unknown"])
  /\ stage' = IF cleaned THEN [stage EXCEPT ![f] = {}] ELSE stage
  /\ UNCHANGED <<server, net, reply>>

Resend(f) ==
  /\ w[f].pc = "resend"
  /\ net' = net \cup {<<f, 2>>}
  /\ Update(f, [pc |-> "waiting", attempt |-> 2])
  /\ UNCHANGED <<server, stage, reply>>

AllDone ==
  /\ \A f \in Writers : w[f].pc \in Terminal
  /\ net = {}
  /\ UNCHANGED vars

Next ==
  \/ \E f \in Writers : Claim(f)
  \/ \E f \in Writers : ClaimState(f)
  \/ \E f \in Writers : ClaimVersion(f)
  \/ \E f \in Writers, k \in Keys : StageBatch(f, k)
  \/ \E f \in Writers : StageExpires(f)
  \/ \E f \in Writers : Rollback(f)
  \/ \E f \in Writers : RollbackFails(f)
  \/ \E f \in Writers : Kill(f)
  \/ \E f \in Writers : SendCommit(f)
  \/ \E f \in Writers, n \in Attempts : ScriptRuns(f, n)
  \/ \E f \in Writers, cleaned \in BOOLEAN : ReplyArrives(f, cleaned)
  \/ \E f \in Writers : ConnectionError(f)
  \/ \E f \in Writers, cleaned \in BOOLEAN : GiveUp(f, cleaned)
  \/ \E f \in Writers : Resend(f)
  \/ AllDone

RowsAndStateTogether ==
  /\ \A k \in Keys : data[k] \in Writers => data[k] \in applied
  /\ lastTx # NoTx => lastTx \in applied

CompletePromote == ~badPromote

NoLostUpdate == ~lostUpdate

HonestOutcome ==
  \A f \in Writers :
    /\ w[f].reported = "ok" => f \in applied
    /\ w[f].reported \in {"conflict", "stage-lost"} => f \notin applied
    /\ w[f].reported = "undecided" => applied \ {f} # {}

====
