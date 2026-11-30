---
"@datatap/core": patch
---

Order incremental cursor values by meaning instead of by text. Timestamps with different UTC offsets or trimmed fractions, and number-like strings such as `"9"` and `"10"`, no longer cause later records to be dropped.
