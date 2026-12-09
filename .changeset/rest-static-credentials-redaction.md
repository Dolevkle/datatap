---
"@datatap/rest": patch
---

A bearer token, API key or basic password that a server echoes in an error body or status text no longer appears in the run error. The client already redacted OAuth2 secrets and fetched tokens, and now redacts these credentials too.
