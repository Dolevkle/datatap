---- MODULE RedisCommit ----
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS Writers, Choices, Existing, Variant

VARIABLES version, lastTx, data, index, stage, net, reply, applied, badPromote, lostUpdate,
          removedBy, staleDelete, w

vars == <<version, lastTx, data, index, stage, net, reply, applied, badPromote, lostUpdate,
          removedBy, staleDelete, w>>

server == <<version, lastTx, data, index, applied, badPromote, lostUpdate, removedBy, staleDelete>>

Is(variant) == Variant = variant

Keys == {"a", "b"}
NoTx == 0
OldTx == 9
Attempts == {1, 2}
Terminal == {"done", "aborted", "killed"}

NoStage == [k \in Keys |-> "none"]

Put(k) == <<k, "put">>
Del(k) == <<k, "del">>

Workloads ==
  <<[replace |-> FALSE, ops |-> <<Put("a")>>],
    [replace |-> FALSE, ops |-> <<Put("b")>>],
    [replace |-> TRUE, ops |-> <<>>],
    [replace |-> TRUE, ops |-> <<Put("b")>>],
    [replace |-> FALSE, ops |-> <<Del("a")>>],
    [replace |-> FALSE, ops |-> <<Put("a"), Del("a")>>],
    [replace |-> FALSE, ops |-> <<Del("b"), Put("b")>>],
    [replace |-> FALSE, ops |-> <<Put("b"), Del("a")>>]>>

Fresh(load) ==
  [replace |-> load.replace, ops |-> load.ops, pc |-> "init", stateVersion |-> 0,
   claimedVersion |-> 0, truncates |-> FALSE, sent |-> 0, staged |-> 0, attempt |-> 0,
   reported |-> "none"]

StagedKeys(f) == {k \in Keys : stage[f][k] # "none"}

LastKind(ops, k) ==
  LET at == {i \in 1..Len(ops) : ops[i][1] = k}
  IN IF at = {} THEN "none" ELSE ops[CHOOSE i \in at : \A j \in at : j <= i][2]

Intended(f) == [k \in Keys |-> LastKind(w[f].ops, k)]

Init ==
  /\ \E existing \in Existing :
       /\ version = IF existing THEN 1 ELSE 0
       /\ data = [k \in Keys |-> IF existing /\ k = "a" THEN OldTx ELSE NoTx]
       /\ index = IF existing THEN {"a"} ELSE {}
  /\ lastTx = NoTx
  /\ stage = [f \in Writers |-> NoStage]
  /\ net = {}
  /\ reply = [c \in Writers \X Attempts |-> "none"]
  /\ applied = {}
  /\ badPromote = FALSE
  /\ lostUpdate = FALSE
  /\ removedBy = {}
  /\ staleDelete = FALSE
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

StageBatch(f) ==
  /\ w[f].pc = "staging"
  /\ w[f].sent < Len(w[f].ops)
  /\ LET op == w[f].ops[w[f].sent + 1]
         k == op[1]
         kind == op[2]
         direct == (Is("promote-outside-script") /\ kind = "put")
                   \/ (Is("delete-outside-script") /\ kind = "del")
     IN /\ IF direct
              THEN /\ data' = [data EXCEPT ![k] = IF kind = "put" THEN f ELSE NoTx]
                   /\ index' = IF kind = "put" THEN index \cup {k} ELSE index \ {k}
                   /\ removedBy' = IF kind = "del" THEN removedBy \cup {f} ELSE removedBy
                   /\ UNCHANGED stage
              ELSE /\ stage' = [stage EXCEPT ![f][k] = kind]
                   /\ UNCHANGED <<data, index, removedBy>>
        /\ Update(f, [sent |-> w[f].sent + 1,
                      staged |-> IF (direct /\ kind = "del") \/ stage[f][k] # "none"
                                   THEN w[f].staged ELSE w[f].staged + 1])
  /\ UNCHANGED <<version, lastTx, net, reply, applied, badPromote, lostUpdate, staleDelete>>

StageExpires(f) ==
  /\ stage[f] # NoStage
  /\ stage' = [stage EXCEPT ![f] = NoStage]
  /\ UNCHANGED <<server, net, reply, w>>

Rollback(f) ==
  /\ w[f].pc = "staging"
  /\ stage' = [stage EXCEPT ![f] = NoStage]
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
  /\ w[f].sent = Len(w[f].ops)
  /\ net' = net \cup {<<f, 1>>}
  /\ Update(f, [pc |-> "waiting", attempt |-> 1])
  /\ UNCHANGED <<server, stage, reply>>

Result(f) ==
  IF ~Is("resend-without-tx-check") /\ lastTx = f THEN "ok"
  ELSE IF ~Is("no-version-check") /\ version # w[f].claimedVersion THEN "conflict"
  ELSE IF ~Is("no-count-check") /\ Cardinality(StagedKeys(f)) # w[f].staged THEN "stage-lost"
  ELSE "applied"

Applies(f) ==
  LET st == stage[f]
      puts == {k \in Keys : st[k] = "put"}
      tombstones == {k \in Keys : st[k] = "del"}
      removed == IF Is("script-skips-tombstones") THEN {} ELSE tombstones
      clears == w[f].truncates /\ ~Is("replace-keeps-old")
      after == [k \in Keys |-> IF k \in puts THEN f
                               ELSE IF k \in removed THEN NoTx
                               ELSE IF clears /\ k \in index /\ k \notin tombstones THEN NoTx
                               ELSE data[k]]
      indexAfter == IF clears THEN puts ELSE (index \ removed) \cup puts
  IN /\ data' = after
     /\ index' = indexAfter
     /\ version' = version + 1
     /\ lastTx' = f
     /\ stage' = [stage EXCEPT ![f] = NoStage]
     /\ applied' = applied \cup {f}
     /\ removedBy' = IF removed # {} THEN removedBy \cup {f} ELSE removedBy
     /\ staleDelete' = (staleDelete \/ \E k \in tombstones : after[k] # NoTx \/ k \in indexAfter)
     /\ badPromote' = (badPromote \/ st # Intended(f)
                        \/ (w[f].truncates /\ \E k \in Keys \ StagedKeys(f) : after[k] # NoTx))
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
       /\ stage' = IF result # "ok" /\ cleaned THEN [stage EXCEPT ![f] = NoStage] ELSE stage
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
  /\ stage' = IF cleaned THEN [stage EXCEPT ![f] = NoStage] ELSE stage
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
  \/ \E f \in Writers : StageBatch(f)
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

DeletionsWithState ==
  /\ removedBy \subseteq applied
  /\ ~staleDelete

NoLostUpdate == ~lostUpdate

HonestOutcome ==
  \A f \in Writers :
    /\ w[f].reported = "ok" => f \in applied
    /\ w[f].reported \in {"conflict", "stage-lost"} => f \notin applied
    /\ w[f].reported = "undecided" => applied \ {f} # {}

====
