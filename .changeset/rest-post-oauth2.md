---
"@datatap/rest": minor
---

Add POST endpoints to `datatap/rest`. A resource with `method: "POST"` and an optional JSON `body` sends the body with `content-type: application/json`, which APIs such as Notion queries, HubSpot search and Elasticsearch need for reads. The paginator's parameters (`cursor` and `page-number` `param`, `offsetParam`, `limitParam`) and the incremental `cursor.param` become top-level keys of the body, while `params` stays in the query string. A next URL or link is requested with the same method and body, a 301, 302 or 303 redirect turns a POST into a GET without a body, and a 307 or 308 redirect resends both. POSTs are retried like GETs. A loop is detected by method, URL and body together. Error messages name the real method. `resource()` throws a `TypeError` for an unsupported `method`, a `body` without `method: "POST"`, and a `body` that is not a plain object of JSON values.
