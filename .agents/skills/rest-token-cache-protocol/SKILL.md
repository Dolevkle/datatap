---
name: rest-token-cache-protocol
description: Formally verify the OAuth2 single-flight token cache, interruption, expiry, and 401 discard/retry protocol with the BFS model checker in verify/formal/rest-token-cache.mjs.
---

# REST Token Cache Protocol Verification

Covered files: `packages/rest/src/token-cache.ts` and the `credentialsFor`/`sendOnce`/`send` 401 refresh path in `packages/rest/src/client.ts`.

```sh
node verify/formal/rest-token-cache.mjs
node verify/formal/rest-token-cache.mjs --verify-variants
node verify/formal/rest-token-cache.mjs --list-variants
```

When changing token state transitions, interruptibility boundaries, waiter retries, expiry checks, or 401 discard/retry, update `verify/formal/rest-token-cache.mjs` to match the code and rerun `--verify-variants`. Never weaken an invariant to hide a real counterexample.
