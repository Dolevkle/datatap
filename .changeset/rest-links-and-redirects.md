---
"@datatap/rest": patch
---

Follow `Link` header next URLs that contain commas, and match `rel` case-insensitively. Follow redirects inside the client so credentials, including API keys in a header or the query, are never sent to another origin after a redirect. As with `fetch`'s own redirects, `authorization`, `cookie` and `proxy-authorization` headers you set in `headers`, and a header with the `api-key` auth's name, are dropped once a redirect leaves the origin.
