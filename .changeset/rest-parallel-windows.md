---
"@datatap/rest": minor
"datatap": minor
---

`datatap/rest`: a resource takes a `window` option (`from`, `to`, `start`, `size`, `toParam`) that splits a backfill into time windows fetched in parallel, up to the client's `concurrency`, instead of one page after another. A run without a stored cursor uses the windows, and a run with one fetches as before. A windowed run yields one composite position that holds the state of every window, so a crash resumes each window where it stopped and skips the finished ones.
