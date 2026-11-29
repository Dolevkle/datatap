# datatap verification map

This directory is the maintained source for proving datatap's user-facing behavior with real runs. The user is an app developer whose program calls `createPipeline(...).run(...)`. Read this index, then use the matching feature file as the recipe. The harness and scripts are described in [`../SKILL.md`](../SKILL.md).

## Baseline preconditions

- Run from the repo root after `vp install`. `node examples/verify-pipeline.ts nope` prints usage with exit code 2.
- SQLite: a database path that does not exist yet, in the scratchpad or `.verify-evidence/`.
- Postgres: `.agents/skills/verify/scripts/postgres.sh up` printed a URL, and each run uses a fresh `--schema`.
- The fixture API is started by this run (`serve`) and killed by this run. Never point the harness at an API or database the user owns.

## Driving conventions

- Start each recipe from an empty database unless its preconditions say otherwise.
- Wait for server log lines (`listening`, `hanging`, `failing`) instead of sleeping.
- Run the harness with `node`, not `vpx`, so the PID you `kill -9` is the pipeline process.
- Run each recipe on both SQLite and Postgres when the change touches a destination or the engine. A result on one destination does not prove the other.

## Proof and skip reporting

- A proof has the server log, the run log (`progress`, `result` or `run-error`, exit status) and a `dump` of the database after the run.
- Check stored state, not only `result`: `rows` vs `distinct_ids`, `max_cursor` vs `state.resources.<resource>.incremental.lastValue`, `loads`, and `sample` values.
- Name the feature ID and destination with every artifact.
- If a journey cannot run (Docker down, port blocked), report the command and the unmet precondition. Do not report it as verified through the other destination.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, then exactly four H2 sections: `Sub-features`, `How to get to it (user POV)`, `Driving it with verify-pipeline`, `Gotchas`.

## Features

- [Crash recovery](./crash-recovery.md): a run killed mid-resource commits nothing for that resource, and the rerun loads everything once.
- [Incremental merge](./incremental-merge.md): the cursor and boundary skip loaded records, and updated records are upserted by key.
- [Failure outcomes](./failure-outcomes.md): an API failure rejects with a `RunError` that lists per-resource outcomes and leaves the failed resource rolled back.
- [Schema and write modes](./schema-and-write-modes.md): inferred column types, flattening, `replace` and `fullRefresh`.
