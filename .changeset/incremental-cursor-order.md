---
"@datatap/core": patch
---

Order incremental cursor values by meaning instead of by text. Timestamps with different UTC offsets or trimmed fractions, and number-like strings such as `"9"` and `"10"`, no longer cause later records to be dropped. Cursor strings of different kinds (numbers, zoned timestamps, other text) now sort by kind first, so the stored cursor no longer depends on the order records arrive in.
