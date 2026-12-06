---
"@datatap/rest": minor
---

`datatap/rest` resources resume from checkpoints. A resource without a `parent` yields a position after each page that has a next page, holding the method, URL and, for a POST, the body of the next request, so a run that fails, is cancelled or is killed keeps the pages it committed and the next run continues at the next page. The stored position never holds an `api-key` query parameter or a header. A position that the resource cannot use fails the run with a `data` error that says to run with `restart: true`. A dependent resource stays all or nothing.
