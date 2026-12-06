---
"@datatap/rest": minor
---

`datatap/rest` resources resume from checkpoints. A resource without a `parent` yields a position after each page that has a next page, holding the method, URL (including `params`) and, for a POST, the body of the next request, so a run that fails, is cancelled or is killed keeps the pages it committed and the next run continues at the next page. The stored position strips `auth` credentials (including an `api-key` query parameter) and never stores headers; pass secrets through `auth`, not `params` or `body`. A position that the resource cannot use fails the run with a `data` error that says to run with `restart: true`. A dependent resource stays all or nothing.
