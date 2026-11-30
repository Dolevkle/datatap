---
"@datatap/core": patch
---

Order incremental cursor values by meaning instead of by text. Timestamps with different UTC offsets or trimmed fractions, and number-like strings such as `"9"` and `"10"`, no longer cause later records to be dropped. Dates (`2026-01-01`) and date-times without a zone compare as UTC instants with zoned timestamps, so a `start` written as a date no longer skips every later record. Cursor strings of different kinds now sort by kind first, so the stored cursor no longer depends on the order records arrive in. A record whose cursor value is not a number or a valid date (`""`, `0000-00-00`, `2026-02-30`) sorts below all of them, so it is loaded when first seen and never hides later records.
