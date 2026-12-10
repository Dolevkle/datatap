---
"@datatap/graphql": minor
"@datatap/rest": minor
---

A `graphql()` resource can now depend on another. `resource(name, { parent, parentVariables, include, query })` runs the child query once per record of a parent `graphql()` resource and sends the fields that `parentVariables` maps (`{ number: "number" }`, a variable name and a dotted field path of the parent record) as variables, with their JSON type kept. `include` copies parent fields onto each child record as `_<parent>_<field>`, as it does in `rest()`, and `graphql({ concurrency })` runs the children of several parents at once. A parent field that is missing, `null`, an object, an array or an integer beyond `Number.MAX_SAFE_INTEGER` fails the run as a `data` error that names the variable, the field and the parent's URL, and sends no request. As for `rest()`, a child run fetches its parent in full and has no resume position, so a failed child run starts again from the first parent.

A GraphQL record whose nested connection has more pages (`pageInfo.hasNextPage` is `true`) used to be stored with only its first page. It now fails the run as a `data` error that names the path of that connection, for example `data.issues.nodes[3].comments`, and says to load it as its own resource with `parent` or to leave `pageInfo` out of the nested selection to keep only its first page. A `nodes` or `edges` connection that selects `totalCount` reports it as the estimated total.

`@datatap/rest/internal` now exports `loadPages`, `registerPlan`, `planOf` and the `PagedPlan` type in place of `loadPaged`. A source builds one `PagedPlan` with an `endpointAt` function, and the parent and child loop, includes and resume positions are shared by every source.
