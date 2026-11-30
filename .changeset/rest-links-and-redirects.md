---
"@datatap/rest": patch
---

Follow `Link` header next URLs that contain commas, read only the parameter named `rel` (case-insensitively, so `rel=next` inside a `title` or a `data-rel` parameter is ignored), and match its relation types case-insensitively. Follow redirects inside the client. Every request, including next pages and each redirect hop, gets its headers from the configuration and its own URL: the `auth` credentials and the `authorization`, `cookie` and `proxy-authorization` headers you set in `headers` (plus a header with the `api-key` auth's name) are sent only to the client's own origin, and sent again when a redirect chain returns there. A query `api-key` is removed from the URL of a request to another origin, so a redirect or next link that copies the query string no longer leaks it. Put any other secret header in `auth` as an `api-key` so it is scoped the same way.
