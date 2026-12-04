# verify

The harness behind the `verify` agent skill in [`.agents/skills/verify`](../.agents/skills/verify/SKILL.md). It is not an example of how to use datatap. It drives datatap the way an app developer does, so agents can prove a change works outside the unit tests:

- `serve` starts a local fixture REST API that can hang or fail on a chosen page.
- `run` runs a real REST-to-SQLite, REST-to-Postgres or REST-to-DuckDB pipeline.
- `dump` prints the stored rows, cursors and state as JSON.
- `check <journey>/<step>` asserts a journey's expected end state, printing one `PASS` or `FAIL` line per check.

Run the whole set of journeys with `.agents/skills/verify/scripts/journeys.sh`. It lives in its own private workspace package so `vp check` type-checks it against the public API and knip covers it.
