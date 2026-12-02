---
"@datatap/rest": minor
---

Add dependent resources to `datatap/rest`. A resource with `parent: { resource, include }` runs once for each record of another resource that the other resource's `map` keeps, and takes `{field}` placeholders in its `endpoint.path` from the parent's API record, for example `issues/{number}/comments`. A value is URL-encoded into one path segment, and a missing, `null`, object or array value (or an empty string, `.`, `..`, or an integer `JSON.parse` could not hold exactly) fails the run with a `data` error that names the resource, the placeholder and the parent's URL. `include` copies parent fields onto each child record as `_<parent>_<field>`. The child fetches the parent's endpoint again, so every resource keeps its own table, transaction and cursor. `restApi()` throws a `TypeError` for an unknown parent, a parent cycle, a placeholder with no parent, and a parent with no placeholder.

A `restApi` resource's `load` now yields one array per fetched page instead of one record at a time, as `load` functions may, so a large page no longer costs one stream step and one async-iterator step per record. Empty pages, and pages where `map` drops every record, are not yielded.
