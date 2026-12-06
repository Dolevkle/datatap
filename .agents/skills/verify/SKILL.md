---
name: verify
description: Run real end-to-end datatap pipelines against a local fixture API and SQLite, Postgres, DuckDB, filesystem, or S3 (Floci) destinations. Use to prove changes to core, destinations, or datatap/rest outside unit tests.
---

# Verify datatap

Run all journeys (starts and stops Postgres and Floci automatically):

```sh
vp run verify:all
vp run verify:all -- --destination sqlite --destination duckdb
vp run verify:all -- --no-docker
```

Run a single journey or inspect the harness CLI:

```sh
verify/scripts/journeys.sh --sqlite /tmp/verify.db --journey incremental
node verify/pipeline.ts --help
```

Prove journeys still catch cross-process/crash/lock regressions:

```sh
verify/scripts/mutate.sh --out /tmp/verify-trust [--postgres URL] [--destination sqlite|postgres|duckdb|filesystem]
```

Evidence logs and `.dump.json` snapshots land in `.verify-evidence/`. Never `pkill node`; clean up containers via `verify/scripts/postgres.sh down` / `verify/scripts/floci.sh down` if started manually.
