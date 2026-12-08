export const title = "One run appends one file to a new table";

const PHASE = {
  init: "Run started",
  inserting: "Writing rows",
  commitClose: "Commit: closing the file",
  complete: "Commit: making the upload visible",
  writeLock: "Commit: about to write the state object",
  writeCas: "Commit: state object locked",
  writeUnlock: "State object written, lock held",
  recoverRead: "Write failed without an answer, reading the state object again",
  cleanList: "Committed, looking for orphaned files",
  cleanReread: "Committed, reading the state object again before deleting",
  cleanup: "Deleting files",
  rollback: "Rolling back: aborting uploads",
  committed: "Committed",
  aborted: "Failed, rolled back",
  killed: "Process killed",
};

const DELETING = {
  failedCommit: "Commit failed, deleting the files it completed",
  conflict: "Lost the state write, deleting this run's files",
  recoverFailed: "Write did not land, deleting this run's files",
  recoverLanded: "Write landed, deleting files the state does not list",
  orphan: "Committed, deleting orphaned files",
  replaced: "Committed, deleting replaced files",
};

export const state = (v) => {
  const run = v.w[1];

  if (run.pc === "inserting") {
    return run.open ? "Writing rows, upload open" : "Writing rows, no file yet";
  }

  return run.pc === "cleanup" ? DELETING[run.deleteContext] : PHASE[run.pc];
};

export const group = (v) => {
  const run = v.w[1];

  if (["committed", "aborted", "killed"].includes(run.pc)) {
    return run.pc;
  }

  return v.version > 0 ? "landed" : run.pc === "rollback" ? "failing" : "running";
};

export const colors = {
  running: "blue",
  landed: "purple",
  failing: "orange",
  committed: "teal",
  aborted: "pink",
  killed: "tan",
};

const STEP = {
  Kill: "SIGKILL",
  Claim: "claim reads the state object",
  OpenFile: "the first batch opens an upload",
  FirstPartFails: "the first part fails",
  WriteState: "the stream ends, writeState",
  FailsBeforeCommit: "the source fails or the signal fires",
  CloseFiles: "the footer is written",
  CloseFilesFails: "writing the footer fails",
  CompleteUpload: "upload.complete",
  CompleteFails: "upload.complete fails",
  CompleteLandsButFails: "upload.complete lands but reports a failure",
  StartMerge: "nothing to merge",
  StateLocked: "the state object is locked",
  LockState: "storage.write takes the lock",
  StoreState: "the conditional write lands",
  WriteLandsButFails: "the write lands but reports a failure",
  WriteFailsUnknown: "the write fails without an answer",
  WriteConflicts: "the state object changed",
  UnlockState: "the lock is released",
  ConfirmReadFails: "the read fails",
  ConfirmWritten: "the state object is read again",
  ListFails: "listing fails, cleanup is skipped",
  ListOrphans: "old files are listed",
  OrphanReadFails: "the read fails, cleanup is skipped",
  OrphanRead: "the state object is read again",
  DeleteFile: "a file is deleted",
  DeleteFails: "a delete fails, logged",
  CleanupEnds: "nothing left to delete",
  AbortUpload: "upload.abort",
  AbortFails: "upload.abort fails, logged",
  RollbackEnds: "nothing left to abort",
};

export const step = (action) => STEP[action.replace(/\(.*$/, "")] ?? action;
