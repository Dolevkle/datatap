---- MODULE FilesystemCommit ----
EXTENDS Naturals

CONSTANTS Writers, Choices, Existing, Variant

VARIABLES version, files, visible, staged, lock, unclean, lostWrite, resurrected, w

vars == <<version, files, visible, staged, lock, unclean, lostWrite, resurrected, w>>

Is(variant) == Variant = variant

Workloads ==
  <<[mode |-> "append", target |-> 1, deletes |-> FALSE],
    [mode |-> "append", target |-> 2, deletes |-> FALSE],
    [mode |-> "replace", target |-> 0, deletes |-> FALSE],
    [mode |-> "replace", target |-> 1, deletes |-> FALSE],
    [mode |-> "replace", target |-> 2, deletes |-> FALSE],
    [mode |-> "merge", target |-> 1, deletes |-> FALSE],
    [mode |-> "merge", target |-> 0, deletes |-> TRUE],
    [mode |-> "merge", target |-> 1, deletes |-> TRUE]>>

NoWriter == 0
Old == <<NoWriter, "old", 0>>
File(f, i) == <<f, "file", i>>
Rewrite(f, i) == <<f, "rewrite", i>>
Below(n) == {i \in 0..7 : i < n}
Terminal == {"committed", "aborted", "killed"}

Fresh(mode, target, deletes) ==
  [mode |-> mode, target |-> target, deletes |-> deletes, pc |-> "init", claimedVersion |-> 0, claimedFiles |-> {},
   truncated |-> FALSE, open |-> FALSE, pending |-> 0, completed |-> 0, deleteQueue |-> {},
   deleteContext |-> "none", abortQueue |-> {}, mergeQueue |-> {}, rewrites |-> 0,
   inFlight |-> {}, obsolete |-> {}, intended |-> {}, listed |-> {}]

Ended(r, pc, inFlight) ==
  [Fresh(r.mode, r.target, r.deletes) EXCEPT !.pc = pc, !.inFlight = inFlight]

Init ==
  /\ \E existing \in Existing :
       /\ version = IF existing THEN 1 ELSE 0
       /\ files = IF existing THEN {Old} ELSE {}
       /\ visible = IF existing THEN {Old} ELSE {}
  /\ staged = {}
  /\ lock = NoWriter
  /\ unclean = FALSE
  /\ lostWrite = FALSE
  /\ resurrected = FALSE
  /\ \E pick \in [Writers -> Choices] :
       /\ \A a, b \in Writers : a < b => pick[a] <= pick[b]
       /\ w = [f \in Writers |-> Fresh(Workloads[pick[f]].mode, Workloads[pick[f]].target, Workloads[pick[f]].deletes)]

a ++ b == [k \in DOMAIN a \cup DOMAIN b |-> IF k \in DOMAIN a THEN a[k] ELSE b[k]]
Merge(r, changes) == [k \in DOMAIN r |-> IF k \in DOMAIN changes THEN changes[k] ELSE r[k]]
Update(f, changes) == w' = [w EXCEPT ![f] = Merge(w[f], changes)]
Ends(f, pc) == w' = [w EXCEPT ![f] = Ended(w[f], pc, w[f].inFlight)]

Created(f) == w[f].pending + (IF w[f].open THEN 1 ELSE 0)
Pending(f) == {File(f, i) : i \in Below(w[f].pending)}
Completed(f) == {File(f, i) : i \in Below(w[f].completed)}
RewritesUpTo(f, count) == {Rewrite(f, i) : i \in Below(count)}
Rewrites(f) == RewritesUpTo(f, w[f].rewrites)
RunKeys(f) == Pending(f) \cup Rewrites(f)
Uncompleted(f, created) == {File(f, i) : i \in Below(created) \ Below(w[f].completed)}

Deletes(f) == w[f].deletes

\* The row of the one key that every deleting writer removes. Old holds it, and so does
\* every file that a writer without deletes wrote or rewrote, because that writer may have
\* loaded the key. A deleting writer's own files and rewrites hold it only when the
\* rewrite keeps tombstoned rows.
Holds(key) ==
  \/ key = Old
  \/ key[1] \in Writers /\ ~w[key[1]].deletes
  \/ key[1] \in Writers /\ key[2] = "rewrite" /\ Is("rewrite-keeps-tombstoned-rows")

ObsoleteKeys(f) ==
  IF w[f].truncated THEN w[f].claimedFiles
  ELSE IF w[f].mode = "merge" THEN w[f].obsolete ELSE {}

SkipsMerge(f) == Is("delete-only-skips-rewrite") /\ Deletes(f) /\ w[f].target = 0

MergePhase(f) == IF w[f].mergeQueue # {} /\ ~SkipsMerge(f) THEN "merge" ELSE "writeLock"

NextFiles(f) ==
  IF w[f].truncated THEN Pending(f)
  ELSE (w[f].claimedFiles \ w[f].obsolete) \cup Rewrites(f) \cup Pending(f)

RollsBack(f, created) == [pc |-> "rollback", abortQueue |-> Uncompleted(f, created)]

FailedPrepare(f, rewriteCount) ==
  LET doomed == Completed(f) \cup RewritesUpTo(f, rewriteCount) IN
  IF Is("skip-failed-commit-cleanup") \/ doomed = {}
    THEN [rewrites |-> rewriteCount, pc |-> "rollback", abortQueue |-> Uncompleted(f, w[f].pending)]
    ELSE [rewrites |-> rewriteCount, pc |-> "cleanup", deleteQueue |-> doomed,
          deleteContext |-> "failedCommit"]

LostConflict(f, skip) ==
  IF Is(skip) \/ RunKeys(f) = {}
    THEN RollsBack(f, w[f].pending)
    ELSE [pc |-> "cleanup", deleteQueue |-> RunKeys(f), deleteContext |-> "conflict"]

AfterCommit(f) ==
  IF ObsoleteKeys(f) # {}
    THEN [pc |-> "cleanup", deleteQueue |-> ObsoleteKeys(f), deleteContext |-> "replaced"]
    ELSE [pc |-> "cleanList"]

AmbiguousWrite(f) ==
  IF Is("delete-on-ambiguous-write") /\ RunKeys(f) # {}
    THEN [intended |-> NextFiles(f), pc |-> "cleanup", deleteQueue |-> RunKeys(f),
          deleteContext |-> "conflict"]
    ELSE [intended |-> NextFiles(f), pc |-> "recoverRead"]

Kill(f) ==
  /\ w[f].pc \notin Terminal \cup {"init"}
  /\ w' = [w EXCEPT ![f] = Ended(w[f], "killed", {})]
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

Claim(f) ==
  /\ w[f].pc = "init"
  /\ Update(f, [claimedVersion |-> version, claimedFiles |-> files,
                mergeQueue |-> IF w[f].mode = "merge" THEN files ELSE {},
                pc |-> IF w[f].mode = "replace" /\ version # 0 THEN "truncate" ELSE "inserting"])
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

Truncate(f) ==
  /\ w[f].pc = "truncate"
  /\ Update(f, [truncated |-> TRUE, pc |-> "inserting"])
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

Opens(f) ==
  /\ w[f].pc = "inserting"
  /\ Created(f) < w[f].target
  /\ ~w[f].open
  /\ staged' = staged \cup {File(f, w[f].pending)}
  /\ UNCHANGED <<version, files, visible, lock, unclean, lostWrite, resurrected>>

OpenFile(f) == Opens(f) /\ Update(f, [open |-> TRUE])

FirstPartFails(f) ==
  /\ Opens(f)
  /\ Update(f, [open |-> TRUE] ++ RollsBack(f, w[f].pending + 1))

Closes(f, phase) ==
  /\ w[f].pc = phase
  /\ w[f].open
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

RotateFile(f) ==
  /\ Closes(f, "inserting")
  /\ Created(f) < w[f].target
  /\ Update(f, [open |-> FALSE, pending |-> w[f].pending + 1])

RotateFileFails(f) ==
  /\ Closes(f, "inserting")
  /\ Created(f) < w[f].target
  /\ Update(f, [open |-> FALSE, pending |-> w[f].pending + 1] ++ RollsBack(f, w[f].pending + 1))

WriteState(f) ==
  /\ w[f].pc = "inserting"
  /\ Created(f) = w[f].target
  /\ Update(f, [pc |-> "commitClose"])
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

FailsBeforeCommit(f) ==
  /\ w[f].pc = "inserting"
  /\ Created(f) = w[f].target
  /\ Created(f) > 0
  /\ Update(f, RollsBack(f, Created(f)))
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

CloseFiles(f) ==
  /\ w[f].pc = "commitClose"
  /\ Update(f, [open |-> FALSE, pending |-> Created(f),
                pc |-> IF Is("write-state-before-complete") THEN MergePhase(f) ELSE "complete"])
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

CloseFilesFails(f) ==
  /\ Closes(f, "commitClose")
  /\ Update(f, [open |-> FALSE, pending |-> Created(f)] ++ RollsBack(f, Created(f)))

Completing(f, phase) == w[f].pc = phase /\ w[f].completed < w[f].pending

Lands(f) ==
  /\ staged' = staged \ {File(f, w[f].completed)}
  /\ visible' = visible \cup {File(f, w[f].completed)}

CompleteUpload(f) ==
  /\ Completing(f, "complete") \/ Completing(f, "completeLate")
  /\ Lands(f)
  /\ Update(f, [completed |-> w[f].completed + 1])
  /\ UNCHANGED <<version, files, lock, unclean, lostWrite, resurrected>>

CompleteFails(f) ==
  /\ Completing(f, "complete")
  /\ Update(f, FailedPrepare(f, 0))
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

CompleteLandsButFails(f) ==
  /\ Completing(f, "complete")
  /\ Lands(f)
  /\ unclean' = TRUE
  /\ Update(f, FailedPrepare(f, 0))
  /\ UNCHANGED <<version, files, lock, lostWrite, resurrected>>

Completes(f) == w[f].pc = "complete" /\ w[f].completed = w[f].pending

DeletesOldTooEarly(f) ==
  Is("delete-old-before-state-write") /\ w[f].truncated /\ w[f].claimedFiles # {}

DeleteOldBeforeWrite(f) ==
  /\ Completes(f)
  /\ DeletesOldTooEarly(f)
  /\ Update(f, [pc |-> "cleanup", deleteQueue |-> w[f].claimedFiles,
                deleteContext |-> "replaceBeforeWrite"])
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

StartMerge(f) ==
  /\ Completes(f)
  /\ ~DeletesOldTooEarly(f)
  /\ Update(f, [pc |-> MergePhase(f)])
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

MergeRuns(f) == w[f].pc \in {"merge", "mergeFailing"}
Merging(f, base) == MergeRuns(f) /\ base \in w[f].mergeQueue
Reads(f, base) == Merging(f, base) /\ base \in visible

MergeKeeps(f) ==
  \E base \in w[f].mergeQueue :
    /\ Reads(f, base)
    /\ (~Deletes(f) \/ ~Holds(base) \/ Is("keeps-tombstoned-rows"))
    /\ Update(f, [mergeQueue |-> w[f].mergeQueue \ {base}])
    /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

MergeDrops(f) ==
  \E base \in w[f].mergeQueue :
    /\ Reads(f, base)
    /\ Update(f, [mergeQueue |-> w[f].mergeQueue \ {base}, obsolete |-> w[f].obsolete \cup {base}])
    /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

MergeStartsRewrite(f) ==
  \E base \in w[f].mergeQueue :
    /\ Reads(f, base)
    /\ staged' = staged \cup {Rewrite(f, w[f].rewrites)}
    /\ Update(f, [mergeQueue |-> w[f].mergeQueue \ {base}, obsolete |-> w[f].obsolete \cup {base},
                  rewrites |-> w[f].rewrites + 1,
                  inFlight |-> w[f].inFlight \cup {Rewrite(f, w[f].rewrites)}])
    /\ UNCHANGED <<version, files, visible, lock, unclean, lostWrite, resurrected>>

RewriteLands(f) ==
  \E key \in w[f].inFlight :
    /\ staged' = staged \ {key}
    /\ visible' = visible \cup {key}
    /\ Update(f, [inFlight |-> w[f].inFlight \ {key}])
    /\ UNCHANGED <<version, files, lock, unclean, lostWrite, resurrected>>

MergeFails(f, inFlight) ==
  IF Is("interruptible-commit")
    THEN FailedPrepare(f, w[f].rewrites) ++ [inFlight |-> inFlight, mergeQueue |-> {}]
    ELSE [pc |-> "mergeFailing", inFlight |-> inFlight]

RewriteFails(f) ==
  \E key \in w[f].inFlight :
    /\ MergeRuns(f)
    /\ staged' = IF Is("skip-rewrite-abort") THEN staged ELSE staged \ {key}
    /\ Update(f, MergeFails(f, w[f].inFlight \ {key}))
    /\ UNCHANGED <<version, files, visible, lock, unclean, lostWrite, resurrected>>

MergeReadFails(f) ==
  \E base \in w[f].mergeQueue :
    /\ Merging(f, base)
    /\ Update(f, [mergeQueue |-> w[f].mergeQueue \ {base}] ++ MergeFails(f, w[f].inFlight))
    /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

MergeEnds(f) ==
  /\ w[f].pc = "merge"
  /\ w[f].mergeQueue = {}
  /\ w[f].inFlight = {}
  /\ Update(f, [pc |-> "writeLock"])
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

MergeGivesUp(f) ==
  /\ w[f].pc = "mergeFailing"
  /\ w[f].inFlight = {}
  /\ Update(f, FailedPrepare(f, w[f].rewrites) ++ [mergeQueue |-> {}])
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

StateLocked(f) ==
  /\ w[f].pc = "writeLock"
  /\ lock # NoWriter
  /\ Update(f, LostConflict(f, "skip-locked-cleanup"))
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

LockState(f) ==
  /\ w[f].pc = "writeLock"
  /\ lock = NoWriter
  /\ lock' = f
  /\ Update(f, [pc |-> "writeCas"])
  /\ UNCHANGED <<version, files, visible, staged, unclean, lostWrite, resurrected>>

Matches(f) == Is("unconditional-state-write") \/ version = w[f].claimedVersion

Stores(f) ==
  /\ version' = version + 1
  /\ files' = NextFiles(f)
  /\ lostWrite' = (lostWrite \/ version # w[f].claimedVersion
                    \/ (~w[f].truncated /\ files \ (NextFiles(f) \cup w[f].obsolete) # {}))
  /\ resurrected' = (resurrected \/ (Deletes(f) /\ \E key \in NextFiles(f) : Holds(key)))

StoreState(f) ==
  /\ w[f].pc = "writeCas"
  /\ Matches(f)
  /\ Stores(f)
  /\ Update(f, [intended |-> NextFiles(f), pc |-> "writeUnlock"])
  /\ UNCHANGED <<visible, staged, lock, unclean>>

WriteLandsButFails(f) ==
  /\ w[f].pc = "writeCas"
  /\ Matches(f)
  /\ Stores(f)
  /\ lock' = NoWriter
  /\ unclean' = TRUE
  /\ Update(f, AmbiguousWrite(f))
  /\ UNCHANGED <<visible, staged>>

WriteFailsUnknown(f) ==
  /\ w[f].pc = "writeCas"
  /\ lock' = NoWriter
  /\ unclean' = TRUE
  /\ Update(f, AmbiguousWrite(f))
  /\ UNCHANGED <<version, files, visible, staged, lostWrite, resurrected>>

WriteConflicts(f) ==
  /\ w[f].pc = "writeCas"
  /\ ~Matches(f)
  /\ lock' = NoWriter
  /\ Update(f, LostConflict(f, "skip-conflict-cleanup"))
  /\ UNCHANGED <<version, files, visible, staged, unclean, lostWrite, resurrected>>

UnlockState(f) ==
  /\ w[f].pc = "writeUnlock"
  /\ lock' = NoWriter
  /\ Update(f, IF Is("write-state-before-complete") THEN [pc |-> "completeLate"]
               ELSE IF Is("delete-old-before-state-write") /\ w[f].truncated
                 THEN [pc |-> "cleanList"]
               ELSE AfterCommit(f))
  /\ UNCHANGED <<version, files, visible, staged, unclean, lostWrite, resurrected>>

CompletedLate(f) ==
  /\ w[f].pc = "completeLate"
  /\ w[f].completed = w[f].pending
  /\ Update(f, AfterCommit(f))
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

ConfirmReadFails(f) ==
  /\ w[f].pc = "recoverRead"
  /\ Update(f, RollsBack(f, w[f].pending))
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

Recovers(f, landed, doomed) ==
  Update(f, [pc |-> "cleanup", deleteQueue |-> doomed,
             deleteContext |-> IF landed THEN "recoverLanded" ELSE "recoverFailed"])

ConfirmWritten(f, landed) ==
  /\ w[f].pc = "recoverRead"
  /\ LET ours == RunKeys(f)
         created == w[f].intended \cap ours IN
     IF Is("recover-deletes-all-run-keys")
       THEN IF created = {} THEN ~landed /\ Update(f, RollsBack(f, w[f].pending))
            ELSE /\ landed = (created \subseteq files)
                 /\ Recovers(f, landed, IF landed THEN ours \ files ELSE ours)
       ELSE /\ landed \in (IF ours \cap files # {} THEN {TRUE}
                           ELSE IF version # 0 /\ files = w[f].intended THEN {TRUE, FALSE}
                           ELSE {FALSE})
            /\ Recovers(f, landed, ours \ files)
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

OldEnough(key) ==
  Is("cleanup-ignores-age") \/ key[1] = NoWriter \/ w[key[1]].pc \in Terminal

ListFails(f) ==
  /\ w[f].pc = "cleanList"
  /\ Ends(f, "committed")
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

ListOrphans(f) ==
  /\ w[f].pc = "cleanList"
  /\ LET listed == {key \in visible \cup staged : OldEnough(key)} IN
     Update(f, IF Is("cleanup-keeps-own-manifest")
                 THEN [pc |-> "cleanup", deleteQueue |-> listed \ w[f].intended,
                       deleteContext |-> "orphan"]
                 ELSE [pc |-> "cleanReread", listed |-> listed])
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

OrphanReadFails(f) ==
  /\ w[f].pc = "cleanReread"
  /\ Ends(f, "committed")
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

OrphanRead(f) ==
  /\ w[f].pc = "cleanReread"
  /\ Update(f, [pc |-> "cleanup", deleteQueue |-> w[f].listed \ files, deleteContext |-> "orphan",
                listed |-> {}])
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

Deleting(f, key) == w[f].pc = "cleanup" /\ key \in w[f].deleteQueue

DeleteFile(f) ==
  \E key \in w[f].deleteQueue :
    /\ Deleting(f, key)
    /\ visible' = visible \ {key}
    /\ staged' = IF w[f].deleteContext = "orphan" THEN staged \ {key} ELSE staged
    /\ Update(f, [deleteQueue |-> w[f].deleteQueue \ {key}])
    /\ UNCHANGED <<version, files, lock, unclean, lostWrite, resurrected>>

DeleteFails(f) ==
  \E key \in w[f].deleteQueue :
    /\ Deleting(f, key)
    /\ unclean' = TRUE
    /\ Update(f, [deleteQueue |-> w[f].deleteQueue \ {key}])
    /\ UNCHANGED <<version, files, visible, staged, lock, lostWrite, resurrected>>

CleanupEnds(f) ==
  /\ w[f].pc = "cleanup"
  /\ w[f].deleteQueue = {}
  /\ CASE w[f].deleteContext = "replaced" -> Update(f, [pc |-> "cleanList", deleteContext |-> "none"])
       [] w[f].deleteContext = "orphan" -> Ends(f, "committed")
       [] w[f].deleteContext = "recoverLanded" -> Update(f, [deleteContext |-> "none"] ++ AfterCommit(f))
       [] w[f].deleteContext = "replaceBeforeWrite" ->
            Update(f, [pc |-> "writeLock", deleteContext |-> "none"])
       [] OTHER -> Update(f, [deleteContext |-> "none"] ++ RollsBack(f, w[f].pending))
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

Aborting(f, key) == w[f].pc = "rollback" /\ key \in w[f].abortQueue

AbortUpload(f) ==
  \E key \in w[f].abortQueue :
    /\ Aborting(f, key)
    /\ staged' = staged \ {key}
    /\ Update(f, [abortQueue |-> w[f].abortQueue \ {key}])
    /\ UNCHANGED <<version, files, visible, lock, unclean, lostWrite, resurrected>>

AbortFails(f) ==
  \E key \in w[f].abortQueue :
    /\ Aborting(f, key)
    /\ unclean' = TRUE
    /\ Update(f, [abortQueue |-> w[f].abortQueue \ {key}])
    /\ UNCHANGED <<version, files, visible, staged, lock, lostWrite, resurrected>>

RollbackEnds(f) ==
  /\ w[f].pc = "rollback"
  /\ w[f].abortQueue = {}
  /\ Ends(f, "aborted")
  /\ UNCHANGED <<version, files, visible, staged, lock, unclean, lostWrite, resurrected>>

AllDone ==
  /\ \A f \in Writers : w[f].pc \in Terminal /\ w[f].inFlight = {}
  /\ UNCHANGED vars

Next ==
  \/ \E f \in Writers : Kill(f)
  \/ \E f \in Writers : Claim(f)
  \/ \E f \in Writers : Truncate(f)
  \/ \E f \in Writers : OpenFile(f)
  \/ \E f \in Writers : FirstPartFails(f)
  \/ \E f \in Writers : RotateFile(f)
  \/ \E f \in Writers : RotateFileFails(f)
  \/ \E f \in Writers : WriteState(f)
  \/ \E f \in Writers : FailsBeforeCommit(f)
  \/ \E f \in Writers : CloseFiles(f)
  \/ \E f \in Writers : CloseFilesFails(f)
  \/ \E f \in Writers : CompleteUpload(f)
  \/ \E f \in Writers : CompleteFails(f)
  \/ \E f \in Writers : CompleteLandsButFails(f)
  \/ \E f \in Writers : DeleteOldBeforeWrite(f)
  \/ \E f \in Writers : StartMerge(f)
  \/ \E f \in Writers : MergeKeeps(f)
  \/ \E f \in Writers : MergeDrops(f)
  \/ \E f \in Writers : MergeStartsRewrite(f)
  \/ \E f \in Writers : RewriteLands(f)
  \/ \E f \in Writers : RewriteFails(f)
  \/ \E f \in Writers : MergeReadFails(f)
  \/ \E f \in Writers : MergeEnds(f)
  \/ \E f \in Writers : MergeGivesUp(f)
  \/ \E f \in Writers : StateLocked(f)
  \/ \E f \in Writers : LockState(f)
  \/ \E f \in Writers : StoreState(f)
  \/ \E f \in Writers : WriteLandsButFails(f)
  \/ \E f \in Writers : WriteFailsUnknown(f)
  \/ \E f \in Writers : WriteConflicts(f)
  \/ \E f \in Writers : UnlockState(f)
  \/ \E f \in Writers : CompletedLate(f)
  \/ \E f \in Writers : ConfirmReadFails(f)
  \/ \E f \in Writers, landed \in BOOLEAN : ConfirmWritten(f, landed)
  \/ \E f \in Writers : ListFails(f)
  \/ \E f \in Writers : ListOrphans(f)
  \/ \E f \in Writers : OrphanReadFails(f)
  \/ \E f \in Writers : OrphanRead(f)
  \/ \E f \in Writers : DeleteFile(f)
  \/ \E f \in Writers : DeleteFails(f)
  \/ \E f \in Writers : CleanupEnds(f)
  \/ \E f \in Writers : AbortUpload(f)
  \/ \E f \in Writers : AbortFails(f)
  \/ \E f \in Writers : RollbackEnds(f)
  \/ AllDone

NoDanglingManifest == files \subseteq visible

NoInvisibleManifest == files \cap staged = {}

NoLostCommittedWrite == ~lostWrite

DeletionAppliedWithState == ~resurrected

NoStrayAfterCleanAbortOrConflict ==
  ((\A f \in Writers : w[f].pc \in {"committed", "aborted"} /\ w[f].inFlight = {}) /\ ~unclean) =>
    (visible \subseteq files /\ staged = {} /\ lock = NoWriter)

====
