export const title = "One table while two runs load it";

export const state = (v) =>
  v.progress[2] > 0
    ? v.cursor[1] > 0
      ? "Loaded, a later run's resume point stored"
      : "Partly loaded, resume point stored"
    : v.cursor[1] > 0
      ? "Loaded, cursor stored"
      : "Empty table";

export const group = (v) => (v.progress[2] > 0 ? "partial" : v.cursor[1] > 0 ? "done" : "empty");

export const colors = { partial: "yellow", done: "teal", empty: "tan" };

export const step = (action, _from, to) =>
  !action.startsWith("Commit")
    ? null
    : to.progress[2] > 0
      ? "a run commits a checkpoint"
      : "a run commits its last rows and the cursor";
