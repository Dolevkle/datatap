export const title = "One run appends rows to a new ClickHouse table";

const PHASE = {
  claim: "Run started, listing the marker and stage tables",
  stage: "Creating the stage table",
  ins: "Writing rows into the stage",
  cas: "Staged, about to record the commit",
  verify: "Commit recorded, listing the tables again",
  apCreate: "Moving the stage into the target: creating the target",
  apMove: "Moving the stage into the target: MOVE PARTITION",
  apDrop: "Rows moved, dropping the stage",
  sweep: "Rows moved, nothing else to drop",
  done: "Reported success",
};

export const state = (v) => PHASE[v.w[1].pc];

export const group = (v) => {
  const pc = v.w[1].pc;

  if (pc === "done") {
    return "committed";
  }

  return Object.values(v.chain).some((run) => run !== 0) ? "recorded" : "staging";
};

export const colors = { staging: "blue", recorded: "purple", committed: "teal" };

const STEP = {
  Claim: "claim lists the marker and stage tables",
  CreateStage: "CREATE TABLE stage",
  InsertRow: "INSERT INTO stage",
  CreateMarker: "CREATE TABLE marker, the commit is recorded",
  Verify: "no newer marker, the commit stands",
  CreateTarget: "CREATE TABLE IF NOT EXISTS target",
  MoveStage: "MOVE PARTITION stage to target",
  DropAppliedStage: "DROP TABLE stage",
  ReportsSuccess: "the run reports success",
  AllDone: "the run ended",
};

export const step = (action) => STEP[action.replace(/\(.*$/, "")] ?? action;
