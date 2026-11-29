---
"datatap": minor
"@datatap/core": minor
"@datatap/rest": minor
---

Make the API clearer before the first release, and add the `datatap` package.

- **Breaking:** resource option `writeDisposition` is now `write` (`"append" | "replace" | "merge"`).
- **Breaking:** `incremental: { cursor, initialValue }` is now `incremental: { field, start }`, in core and in `datatap/rest`, so "cursor" only means the pagination style.
- `pipeline.run(target, { fullRefresh: true })` reloads everything: it ignores stored incremental values and empties tables first.
- `pipeline.run(target, { onProgress })` reports `resource-started`, `batch-loaded` and `resource-finished` events. An exception thrown by the callback is logged and the run continues.
- New `datatap` package: install one package and import from `datatap`, `datatap/rest`, `datatap/sqlite` and `datatap/postgres`. All packages are released with the same version.
- `datatap/rest`: an explicit `retry: { maxRetries: undefined }` no longer turns into unlimited retries; each retry option now falls back to its default on its own.
- `IncrementalValue` replaces the `CursorValue` type.
