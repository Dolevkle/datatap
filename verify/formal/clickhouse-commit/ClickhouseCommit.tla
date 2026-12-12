---- MODULE ClickhouseCommit ----
EXTENDS Naturals

CONSTANTS Writers, Pick1, Pick2, Pick3, Retries, Crashes, AmbiguousWrites, FailedMoves,
          FailedDrops, Variant

VARIABLES mk, stg, tx, tgt, chain, limbo, fl, res, w

world == <<mk, stg, tx, tgt, chain, limbo>>

vars == <<mk, stg, tx, tgt, chain, limbo, fl, res, w>>

Is(variant) == Variant = variant

Workloads ==
  <<[rounds |-> 1, kinds |-> <<"append">>],
    [rounds |-> 1, kinds |-> <<"replace">>],
    [rounds |-> 2, kinds |-> <<"append", "append">>],
    [rounds |-> 2, kinds |-> <<"replace", "append">>],
    [rounds |-> 2, kinds |-> <<"append", "noop">>],
    [rounds |-> 1, kinds |-> <<"upsert">>],
    [rounds |-> 1, kinds |-> <<"delete">>],
    [rounds |-> 2, kinds |-> <<"upsert", "delete">>],
    [rounds |-> 2, kinds |-> <<"delete", "upsert">>]>>

Plan == <<Workloads[Pick1], Workloads[Pick2], Workloads[Pick3]>>

Rounds(f) == Plan[f].rounds
Runs == UNION {{10 * f + n : n \in 1..Rounds(f)} : f \in Writers}
Versions == 1..((IF 1 \in Writers THEN Rounds(1) ELSE 0) + (IF 2 \in Writers THEN Rounds(2) ELSE 0)
                + (IF 3 \in Writers THEN Rounds(3) ELSE 0))

NoRun == 0
Absent == [v |-> 0, full |-> FALSE]

Blank ==
  [pc |-> "claim", round |-> 1, base |-> 0, ds |-> {}, dm |-> {}, ap |-> NoRun, ctx |-> "none",
   left |-> 0, thn |-> "none", sw |-> {}]

KindOf(r) == Plan[r \div 10].kinds[r % 10]
Stageful(r) == KindOf(r) # "noop"
Replaces(r) == KindOf(r) = "replace"
Keyed(r) == KindOf(r) \in {"upsert", "delete"}
Erases(r) == KindOf(r) = "delete"
RowsOf(r) == IF Stageful(r) THEN {r} ELSE {}

Kind(f) == Plan[f].kinds[w[f].round]
Me(f) == 10 * f + w[f].round
HasStage(f) == Kind(f) # "noop"

Stage(r) == stg[r].v > 0

Latest ==
  IF \A v \in Versions : mk[v] = NoRun THEN 0
  ELSE CHOOSE v \in Versions : mk[v] # NoRun /\ \A u \in Versions : u > v => mk[u] = NoRun

Init ==
  /\ mk = [v \in Versions |-> NoRun]
  /\ stg = [r \in Runs |-> Absent]
  /\ tx = FALSE
  /\ tgt = [r \in Runs |-> 0]
  /\ chain = [v \in Versions |-> NoRun]
  /\ limbo = {}
  /\ fl = [crash |-> Crashes, ambiguous |-> AmbiguousWrites, move |-> FailedMoves,
           drop |-> FailedDrops]
  /\ res = [r \in Runs |-> "none"]
  /\ w = [f \in Writers |-> Blank]

Begin(f) == IF HasStage(f) THEN "stage" ELSE "cas"
AfterSettle(f, ds, dm) == IF ds = {} /\ dm = {} THEN Begin(f) ELSE "settle"

In(f, pc) == [Blank EXCEPT !.round = w[f].round, !.pc = pc]
Dead == [Blank EXCEPT !.pc = "dead", !.round = 0]
After(f) ==
  [Blank EXCEPT !.round = w[f].round + 1,
                !.pc = IF w[f].round < Rounds(f) THEN "claim" ELSE "done"]

Moves(f, rec) == /\ w' = [w EXCEPT ![f] = rec]
                 /\ UNCHANGED res

Ends(f, kind) == /\ w' = [w EXCEPT ![f] = After(f)]
                 /\ res' = [res EXCEPT ![Me(f)] = kind]

DropsStageThen(f, kind) == [In(f, "dropThen") EXCEPT !.thn = kind]

MarkerLands(v, run) == mk' = [mk EXCEPT ![v] = run]

ChainGrows(v, run) == chain' = IF v > Latest THEN [chain EXCEPT ![v] = run] ELSE chain

Crash(f) ==
  /\ fl.crash > 0
  /\ w[f].pc \notin {"done", "dead"}
  /\ fl' = [fl EXCEPT !.crash = @ - 1]
  /\ w' = [w EXCEPT ![f] = Dead]
  /\ UNCHANGED <<world, res>>

Claim(f) ==
  /\ w[f].pc = "claim"
  /\ LET latest == Latest
         newest == IF latest = 0 THEN NoRun ELSE mk[latest]
         stages == IF latest = 0 THEN {}
                   ELSE {r \in Runs : Stage(r)
                                      /\ (Is("settle-drops-stages-above-latest")
                                          \/ stg[r].v <= latest)}
         older == {v \in Versions : mk[v] # NoRun /\ v < latest}
         applies == newest # NoRun /\ Stageful(newest) /\ Stage(newest)
     IN Moves(f, [w[f] EXCEPT !.base = latest, !.ds = stages, !.dm = older,
                              !.pc = IF applies THEN "apCreate" ELSE AfterSettle(f, stages, older),
                              !.ap = IF applies THEN newest ELSE NoRun,
                              !.ctx = IF applies THEN "settle" ELSE "none",
                              !.left = IF applies THEN Retries ELSE 0])
  /\ UNCHANGED <<world, fl>>

DropListedStage(f) ==
  /\ w[f].pc = "settle"
  /\ \E r \in w[f].ds :
       LET rest == w[f].ds \ {r} IN
       /\ stg' = [stg EXCEPT ![r] = Absent]
       /\ Moves(f, [w[f] EXCEPT !.ds = rest, !.pc = AfterSettle(f, rest, w[f].dm)])
  /\ UNCHANGED <<mk, tx, tgt, chain, limbo, fl>>

DropOlderMarker(f) ==
  /\ w[f].pc = "settle"
  /\ w[f].ds = {}
  /\ \E v \in w[f].dm :
       LET rest == w[f].dm \ {v} IN
       /\ mk' = [mk EXCEPT ![v] = NoRun]
       /\ Moves(f, [w[f] EXCEPT !.dm = rest, !.pc = AfterSettle(f, {}, rest)])
  /\ UNCHANGED <<stg, tx, tgt, chain, limbo, fl>>

CreateStage(f) ==
  /\ w[f].pc = "stage"
  /\ IF w[f].base = 0 \/ tx
       THEN /\ stg' = [stg EXCEPT ![Me(f)] = [v |-> w[f].base + 1, full |-> FALSE]]
            /\ Moves(f, [w[f] EXCEPT !.pc = IF Kind(f) = "replace" THEN "trunc" ELSE "ins"])
       ELSE /\ UNCHANGED stg
            /\ Ends(f, "none")
  /\ UNCHANGED <<mk, tx, tgt, chain, limbo, fl>>

TruncateStage(f) ==
  /\ w[f].pc = "trunc"
  /\ Moves(f, [w[f] EXCEPT !.pc = IF Stage(Me(f)) THEN "ins" ELSE "rollback"])
  /\ UNCHANGED <<world, fl>>

InsertRow(f) ==
  /\ w[f].pc = "ins"
  /\ IF Stage(Me(f))
       THEN /\ IF Is("tombstone-not-staged") /\ Erases(Me(f))
                 THEN /\ UNCHANGED <<stg, tx, tgt>>
                 ELSE IF Is("tombstone-written-to-target") /\ Erases(Me(f))
                   THEN /\ tx' = TRUE
                        /\ tgt' = [tgt EXCEPT ![Me(f)] = 1]
                        /\ UNCHANGED stg
                   ELSE /\ stg' = [stg EXCEPT ![Me(f)].full = TRUE]
                        /\ UNCHANGED <<tx, tgt>>
            /\ Moves(f, IF Is("apply-before-cas")
                          THEN [w[f] EXCEPT !.pc = "apCreate", !.ap = Me(f), !.ctx = "early",
                                            !.left = Retries]
                          ELSE [w[f] EXCEPT !.pc = "cas"])
       ELSE /\ UNCHANGED <<stg, tx, tgt>>
            /\ Moves(f, [w[f] EXCEPT !.pc = "rollback"])
  /\ UNCHANGED <<mk, chain, limbo, fl>>

DropOwnStage(f) ==
  /\ w[f].pc = "rollback"
  /\ stg' = [stg EXCEPT ![Me(f)] = Absent]
  /\ Ends(f, "none")
  /\ UNCHANGED <<mk, tx, tgt, chain, limbo, fl>>

AmbiguousEnd(f) ==
  IF Is("ambiguous-reported-as-success") THEN Ends(f, "success")
  ELSE IF Is("drop-stage-after-ambiguous-cas") /\ HasStage(f)
    THEN Moves(f, DropsStageThen(f, "none"))
    ELSE Ends(f, "none")

CreateMarker(f) ==
  /\ w[f].pc = "cas"
  /\ LET v == w[f].base + 1 IN
     IF mk[v] = NoRun
       THEN /\ MarkerLands(v, Me(f))
            /\ ChainGrows(v, Me(f))
            /\ Moves(f, IF Is("skip-verify")
                          THEN IF HasStage(f)
                                 THEN [In(f, "apCreate") EXCEPT !.ap = Me(f), !.ctx = "commit",
                                                                !.left = Retries]
                                 ELSE In(f, "sweep")
                          ELSE [w[f] EXCEPT !.pc = "verify"])
       ELSE /\ UNCHANGED <<mk, chain>>
            /\ IF HasStage(f) THEN Moves(f, DropsStageThen(f, "conflict"))
               ELSE Ends(f, "conflict")
  /\ UNCHANGED <<stg, tx, tgt, limbo, fl>>

AmbiguousMarkerLandsNow(f) ==
  /\ w[f].pc = "cas"
  /\ fl.ambiguous > 0
  /\ fl' = [fl EXCEPT !.ambiguous = @ - 1]
  /\ LET v == w[f].base + 1 IN
     IF mk[v] = NoRun
       THEN /\ MarkerLands(v, Me(f))
            /\ ChainGrows(v, Me(f))
       ELSE UNCHANGED <<mk, chain>>
  /\ AmbiguousEnd(f)
  /\ UNCHANGED <<stg, tx, tgt, limbo>>

AmbiguousMarkerLandsLater(f) ==
  /\ w[f].pc = "cas"
  /\ fl.ambiguous > 0
  /\ fl' = [fl EXCEPT !.ambiguous = @ - 1]
  /\ limbo' = limbo \cup {[v |-> w[f].base + 1, run |-> Me(f)]}
  /\ AmbiguousEnd(f)
  /\ UNCHANGED <<mk, stg, tx, tgt, chain>>

AmbiguousMarkerNeverLands(f) ==
  /\ w[f].pc = "cas"
  /\ fl.ambiguous > 0
  /\ fl' = [fl EXCEPT !.ambiguous = @ - 1]
  /\ AmbiguousEnd(f)
  /\ UNCHANGED world

Verify(f) ==
  /\ w[f].pc = "verify"
  /\ LET v == w[f].base + 1
         doomed == {r \in Runs : Stage(r) /\ r # Me(f)
                                 /\ (Is("commit-sweeps-stages-above-own") \/ stg[r].v <= v)}
         kind == IF Is("verify-conflict-is-definite") THEN "conflict" ELSE "superseded"
     IN IF Latest > v
          THEN IF HasStage(f) THEN Moves(f, DropsStageThen(f, kind)) ELSE Ends(f, kind)
          ELSE IF ~HasStage(f)
            THEN Moves(f, [In(f, "sweep") EXCEPT !.sw = doomed])
            ELSE IF Is("apply-before-cas")
              THEN Moves(f, [In(f, "apDrop") EXCEPT !.ap = Me(f), !.ctx = "commit",
                                                    !.sw = doomed])
              ELSE Moves(f, [In(f, "apCreate") EXCEPT !.ap = Me(f), !.ctx = "commit",
                                                      !.left = Retries, !.sw = doomed])
  /\ UNCHANGED <<world, fl>>

SweepStage(f) ==
  /\ w[f].pc = "sweep"
  /\ \E r \in w[f].sw :
       /\ stg' = [stg EXCEPT ![r] = Absent]
       /\ Moves(f, [w[f] EXCEPT !.sw = @ \ {r}])
  /\ UNCHANGED <<mk, tx, tgt, chain, limbo, fl>>

ReportsSuccess(f) ==
  /\ w[f].pc = "sweep"
  /\ w[f].sw = {}
  /\ Ends(f, "success")
  /\ UNCHANGED <<world, fl>>

DropOwnStageThen(f) ==
  /\ w[f].pc = "dropThen"
  /\ stg' = [stg EXCEPT ![Me(f)] = Absent]
  /\ Ends(f, w[f].thn)
  /\ UNCHANGED <<mk, tx, tgt, chain, limbo, fl>>

Applied(f) ==
  IF w[f].ctx = "early"
    THEN [w[f] EXCEPT !.pc = "cas", !.ap = NoRun, !.ctx = "none", !.left = 0]
    ELSE [w[f] EXCEPT !.pc = "apDrop"]

CreateTarget(f) ==
  /\ w[f].pc = "apCreate"
  /\ IF Stage(w[f].ap)
       THEN /\ tx' = TRUE
            /\ Moves(f, [w[f] EXCEPT !.pc = "apMove"])
       ELSE /\ UNCHANGED tx
            /\ Moves(f, [w[f] EXCEPT !.pc = "apErr"])
  /\ UNCHANGED <<mk, stg, tgt, chain, limbo, fl>>

MoveStage(f) ==
  /\ w[f].pc = "apMove"
  /\ LET s == w[f].ap IN
     IF Stage(s)
       THEN /\ IF Replaces(s)
                 THEN /\ tgt' = [r \in Runs |-> IF r = s /\ stg[s].full THEN 1 ELSE 0]
                      /\ UNCHANGED stg
                 ELSE /\ tgt' = [tgt EXCEPT ![s] = @ + (IF stg[s].full THEN 1 ELSE 0)]
                      /\ stg' = IF Is("copy-instead-of-move") THEN stg
                                ELSE [stg EXCEPT ![s].full = FALSE]
            /\ Moves(f, Applied(f))
       ELSE /\ UNCHANGED <<stg, tgt>>
            /\ Moves(f, [w[f] EXCEPT !.pc = "apErr"])
  /\ UNCHANGED <<mk, tx, chain, limbo, fl>>

MoveStageFails(f) ==
  /\ w[f].pc = "apMove"
  /\ fl.move > 0
  /\ fl' = [fl EXCEPT !.move = @ - 1]
  /\ Moves(f, [w[f] EXCEPT !.pc = "apErr"])
  /\ UNCHANGED world

StillPending(f) ==
  LET s == w[f].ap IN Stage(s) /\ (Replaces(s) \/ stg[s].full)

CheckPending(f) ==
  /\ w[f].pc = "apErr"
  /\ IF ~StillPending(f)
       THEN Moves(f, Applied(f))
       ELSE IF w[f].left > 0
         THEN Moves(f, [w[f] EXCEPT !.pc = "apCreate", !.left = @ - 1])
         ELSE IF w[f].ctx = "commit"
           THEN IF Is("rollback-drops-stage-after-record")
                  THEN Moves(f, DropsStageThen(f, "none"))
                  ELSE Ends(f, "none")
           ELSE IF w[f].ctx = "early"
             THEN Moves(f, In(f, "rollback"))
             ELSE Ends(f, "none")
  /\ UNCHANGED <<world, fl>>

Finished(f) ==
  [w[f] EXCEPT !.ap = NoRun, !.ctx = "none", !.left = 0,
               !.pc = IF w[f].ctx = "settle" THEN AfterSettle(f, w[f].ds, w[f].dm) ELSE "sweep"]

DropAppliedStage(f) ==
  /\ w[f].pc = "apDrop"
  /\ stg' = [stg EXCEPT ![w[f].ap] = Absent]
  /\ Moves(f, Finished(f))
  /\ UNCHANGED <<mk, tx, tgt, chain, limbo, fl>>

DropAppliedStageFails(f) ==
  /\ w[f].pc = "apDrop"
  /\ w[f].ctx = "commit"
  /\ fl.drop > 0
  /\ fl' = [fl EXCEPT !.drop = @ - 1]
  /\ Moves(f, Finished(f))
  /\ UNCHANGED world

LimboLands ==
  \E q \in limbo :
    /\ limbo' = limbo \ {q}
    /\ IF mk[q.v] = NoRun
         THEN /\ MarkerLands(q.v, q.run)
              /\ ChainGrows(q.v, q.run)
         ELSE UNCHANGED <<mk, chain>>
    /\ UNCHANGED <<stg, tx, tgt, fl, res, w>>

LimboNeverLands ==
  \E q \in limbo :
    /\ limbo' = limbo \ {q}
    /\ UNCHANGED <<mk, stg, tx, tgt, chain, fl, res, w>>

AllDone ==
  /\ \A f \in Writers : w[f].pc \in {"done", "dead"}
  /\ limbo = {}
  /\ UNCHANGED vars

Next ==
  \/ \E f \in Writers : Crash(f)
  \/ \E f \in Writers : Claim(f)
  \/ \E f \in Writers : DropListedStage(f)
  \/ \E f \in Writers : DropOlderMarker(f)
  \/ \E f \in Writers : CreateStage(f)
  \/ \E f \in Writers : TruncateStage(f)
  \/ \E f \in Writers : InsertRow(f)
  \/ \E f \in Writers : DropOwnStage(f)
  \/ \E f \in Writers : CreateMarker(f)
  \/ \E f \in Writers : AmbiguousMarkerLandsNow(f)
  \/ \E f \in Writers : AmbiguousMarkerLandsLater(f)
  \/ \E f \in Writers : AmbiguousMarkerNeverLands(f)
  \/ \E f \in Writers : Verify(f)
  \/ \E f \in Writers : SweepStage(f)
  \/ \E f \in Writers : ReportsSuccess(f)
  \/ \E f \in Writers : DropOwnStageThen(f)
  \/ \E f \in Writers : CreateTarget(f)
  \/ \E f \in Writers : MoveStage(f)
  \/ \E f \in Writers : MoveStageFails(f)
  \/ \E f \in Writers : CheckPending(f)
  \/ \E f \in Writers : DropAppliedStage(f)
  \/ \E f \in Writers : DropAppliedStageFails(f)
  \/ LimboLands
  \/ LimboNeverLands
  \/ AllDone

Committed == {chain[v] : v \in {u \in Versions : chain[u] # NoRun}}

CommittedRows == UNION {RowsOf(r) : r \in Committed}

SinceReplace ==
  LET swaps == {v \in Versions : chain[v] # NoRun /\ Replaces(chain[v])} IN
  IF swaps = {} THEN 1 ELSE CHOOSE v \in swaps : \A u \in swaps : u <= v

Folded ==
  UNION {RowsOf(chain[v]) : v \in {u \in Versions : u >= SinceReplace /\ chain[u] # NoRun}}

VerOf(r) == IF \E v \in Versions : chain[v] = r THEN CHOOSE v \in Versions : chain[v] = r ELSE 0

KeyedLive(S) ==
  LET keyed == {r \in S : Keyed(r)}
      top == CHOOSE r \in keyed : \A u \in keyed : VerOf(u) <= VerOf(r)
  IN IF keyed = {} THEN {} ELSE IF Erases(top) THEN {} ELSE {top}

Healed ==
  LET newest == IF Latest = 0 THEN NoRun ELSE mk[Latest] IN
  IF Latest = 0 THEN [r \in Runs |-> 0]
  ELSE IF Stageful(newest) /\ Stage(newest)
    THEN IF Replaces(newest)
           THEN [r \in Runs |-> IF r = newest /\ stg[newest].full THEN 1 ELSE 0]
           ELSE [tgt EXCEPT ![newest] = @ + (IF stg[newest].full THEN 1 ELSE 0)]
    ELSE tgt

Quiescent == limbo = {} /\ \A f \in Writers : w[f].pc \in {"done", "dead"}

NoUncommittedRowInTarget == \A r \in Runs : tgt[r] > 0 => r \in CommittedRows

NoDuplicateRow == \A r \in Runs : tgt[r] <= 1

SuccessImpliesCommitted == \A r \in Runs : res[r] = "success" => r \in Committed

ConflictImpliesNotCommitted == \A r \in Runs : res[r] = "conflict" => r \notin Committed

QuiescentTargetEqualsChain ==
  Quiescent => \A r \in Runs : ~Keyed(r) => Healed[r] = IF r \in Folded THEN 1 ELSE 0

QuiescentKeyEqualsChain ==
  Quiescent => KeyedLive({r \in Runs : Healed[r] > 0}) = KeyedLive(Folded)

NoSupersededReportOfCommit == \A r \in Runs : res[r] = "superseded" => r \notin Committed

====
