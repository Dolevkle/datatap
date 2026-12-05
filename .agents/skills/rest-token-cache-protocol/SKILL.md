---
name: rest-token-cache-protocol
description: Formally verify the OAuth2 single-flight token cache, interruption, expiry, and 401 discard/retry protocol in packages/rest/src/token-cache.ts and packages/rest/src/client.ts with a deterministic explicit-state BFS model checker. Use whenever changing packages/rest/src/token-cache.ts or the credentialsFor/sendOnce/send 401 token-refresh path in packages/rest/src/client.ts, or when investigating stuck waiters, orphan fetching states, concurrent token fetches, stale 401 discards, or expiry boundary races.
---

# REST Token Cache Protocol Verification

`packages/rest` shares a single OAuth2 client-credentials token across concurrent page requests using an Effect `Ref` (`TokenCache`) and `Deferred` single-flight handoff, with `Effect.uninterruptibleMask` protecting fetch claiming and `onExit(settle)` installation (introduced in commit `89614c4`), waiter retry when a fetcher is interrupted, skew-adjusted expiry checks, and 401 discard-and-retry in `RestClient`. Unit and property tests sample specific schedules; this skill exhaustively checks every reachable interleaving of 3 concurrent request fibers in a bounded model of the protocol.

## Tool choice

This skill runs a zero-dependency deterministic explicit-state BFS model checker in Node.js: [scripts/model-check.mjs](scripts/model-check.mjs).

Neither a JVM/TLC (TLA+) nor Quint is installed on local dev machines or CI runners in this repository, while Node 22, 24, and 26 are already required everywhere. A standalone Node `.mjs` BFS checker runs in ~1.1s with zero installs, explores every reachable state in the bound using exact canonical $S_3$ fiber symmetry and live-ID renumbering, and reconstructs shortest counterexample traces using `token-cache.ts` and `client.ts`'s own function names.

## Properties and harms

Every reachable state is checked against six invariants:

1. **SingleFlight**
   - *Property:* At most one `fetchGrant` call is in flight at any reachable state.
   - *Harm if broken:* Concurrent requests stampede the OAuth2 token endpoint with duplicate `POST` grant requests, risking rate limits and racing cache updates.
2. **NoStuckWaiters**
   - *Property:* Whenever a live fiber is awaiting a `Deferred` that has not completed, a live owner fiber is actively executing or settling that exact `Deferred`; no reachable state deadlocks with a waiter blocked on an unresolved `Deferred`.
   - *Harm if broken:* Request fibers hang forever waiting on an unsettled `Deferred` after a fetch fails or is interrupted.
3. **NoStaleDiscard**
   - *Property:* A `discardToken(cache, sentToken)` call from an earlier 401 never evicts a newer fresh token (`state.token !== sentToken`) and never clears an active `fetching` state.
   - *Harm if broken:* A delayed 401 from an old token wipes out a freshly rotated token or destroys an in-flight fetch, causing unnecessary refetches or concurrent fetches.
4. **NoExpiredTokenServedFromCache**
   - *Property:* A fiber receiving a cache hit (`step.kind === "use"` from `stepOf`) only observes a cached token whose `expiresAt > now` at the moment `stepOf` ran.
   - *Harm if broken:* Requests reuse a token that has already reached or passed its skew-adjusted expiry boundary, triggering avoidable 401 failures.
5. **NoOrphanFetchingState**
   - *Property:* Whenever `cache.kind === "fetching"`, a live owner fiber is actively claiming, fetching, or running `onExit(settle)` for that exact `Deferred`, never already terminated without settling.
   - *Harm if broken:* The cache stays permanently wedged in `fetching(claim)` (the exact race fixed in commit `89614c4`), causing every future request in the run to block forever.
6. **NoSpuriousWaiterInterrupt**
   - *Property:* A fiber that was not itself externally interrupted never terminates with an `Interrupt` exit; a fetcher's interruption causes uninterrupted waiters to loop and retry.
   - *Harm if broken:* Aborting one request fiber's `AbortSignal` kills unrelated concurrent requests that happened to share its in-flight token fetch.

## Run the check

Run from the repository root:

```sh
node .agents/skills/rest-token-cache-protocol/scripts/model-check.mjs
```

Expected output for the baseline model:

- Exits `0`, prints `PASS [baseline] configs=4 states=80202 transitions=352651` (~1.1s).

To prove the checker catches regressions across all six invariants:

```sh
node .agents/skills/rest-token-cache-protocol/scripts/model-check.mjs --verify-variants
```

This runs `baseline` (must pass) plus seven broken protocol variants (each must fail on its predicted invariant with a shortest counterexample trace):

| Variant | Injected break | Predicted violation |
| --- | --- | --- |
| `interruptible-claim-before-settle` | Pre-`89614c4` bug: `Ref.modify` runs outside `uninterruptibleMask`, leaving an interruptible gap before `onExit(settle)` attaches | `NoOrphanFetchingState` |
| `skip-deferred-done-on-failure` | `settle` resets `cache` to `NONE` on non-success exit without completing `Deferred.done(claim, exit)` | `NoStuckWaiters` |
| `unconditional-discard` | `discardToken` resets `fresh` state to `NONE` without checking `state.token === token` | `NoStaleDiscard` |
| `discard-during-fetch` | `discardToken` resets `cache` to `NONE` unconditionally without checking `state.kind === "fresh"` | `NoStaleDiscard` |
| `no-waiter-retry-on-interrupt` | Waiter returns `yield* shared` without looping when `Exit.hasInterrupts(shared)` | `NoSpuriousWaiterInterrupt` |
| `allow-concurrent-fetch` | `stepOf` launches a second fetch instead of returning `wait` when `state.kind === "fetching"` | `SingleFlight` |
| `inclusive-expiry-check` | `stepOf` checks `now <= state.expiresAt` instead of `now < state.expiresAt` | `NoExpiredTokenServedFromCache` |

Run a single variant or list all variants with:

```sh
node .agents/skills/rest-token-cache-protocol/scripts/model-check.mjs --variant <name>
node .agents/skills/rest-token-cache-protocol/scripts/model-check.mjs --list-variants
```

## Code-to-model mapping

Each atomic transition in `scripts/model-check.mjs` corresponds directly to code in `packages/rest/src/token-cache.ts` and `packages/rest/src/client.ts`:

| Model state / step | Code location | What it models |
| --- | --- | --- |
| `ACCESS_STEP`: interrupt before mask | `packages/rest/src/token-cache.ts:68-71` | Fiber interruption before `Effect.uninterruptibleMask` enters; leaves `cache` untouched. |
| `ACCESS_STEP`: `stepOf(now, claim)` -> `use` / `wait` / `fetch` | `packages/rest/src/token-cache.ts:38-48`, `:69-77` | Atomic `Ref.modify(cache, stepOf(now, claim))` reading current clock `now`. Cache hit (`now < state.expiresAt`) moves to `SEND_HTTP`; `fetching` moves to `AWAIT_DEFERRED`; `none` or expired `fresh` transitions cache to `fetching(d)` and enters `FETCH_GRANT` inside `uninterruptibleMask` with `onExit(settle)` attached. |
| `PRE_FETCH_UNMASKED` (broken variant only) | Pre-`89614c4` `token-cache.ts` | Models the historical interruptible point between `Ref.modify` claiming `fetching` and attaching `Effect.onExit(settle)`. |
| `FETCH_GRANT`: `restore(fetchGrant)` | `packages/rest/src/token-cache.ts:79`; `packages/rest/src/client.ts:208-214` | Interruptible OAuth2 token POST (`grantOf` with `signal.aborted` mapped to `Effect.interrupt`). Exits with `success` (fresh token), `fail` (`FetchError`), or `interrupt`, always entering uninterruptible `SETTLE_REF`. |
| `SETTLE_REF`: `onExit(settle) -> Ref.set` | `packages/rest/src/token-cache.ts:50-62` | First uninterruptible step of `settle`: writes `fresh(token, expiryOf(fetchedAt, expiresIn))` on success or `NONE` on failure/interrupt. |
| `SETTLE_DEFERRED`: `onExit(settle) -> Deferred.done` | `packages/rest/src/token-cache.ts:62`, `:81`, `:85-86` | Second uninterruptible step of `settle`: completes `claim` with mapped `Exit`. Fetcher proceeds to `SEND_HTTP` on success, `FAILED` on failure, or `INTERRUPTED` on interrupt. |
| `AWAIT_DEFERRED`: `Effect.exit(Deferred.await(step.outcome))` | `packages/rest/src/token-cache.ts:89-93` | Interruptible wait on `step.outcome`. External interruption terminates the waiter cleanly. On `Deferred` completion: `success` moves to `SEND_HTTP`, `fail` moves to `FAILED`, and `interrupt` loops back to `ACCESS_STEP` because `!Exit.hasInterrupts(shared)` is `false`. |
| `SEND_HTTP`: `sendOnce` -> 200 or 401 | `packages/rest/src/client.ts:224-270` | Interruptible API request carrying `sent.token`. Non-401 (or 401 on the second attempt) ends in `DONE`; first 401 moves to `DISCARD_TOKEN`. |
| `DISCARD_TOKEN`: `discardToken(tokens, sent.token)` | `packages/rest/src/token-cache.ts:97-98`; `packages/rest/src/client.ts:266-269` | Interruptible before `Ref.update`. Atomically resets `cache` to `NONE` iff `state.kind === "fresh" && state.token === sent.token`, marks `retried = true`, and re-enters `ACCESS_STEP` for the single retry. |
| `clock: tick` | `packages/rest/src/token-cache.ts:69` | Advances discrete `Clock.currentTimeMillis` by 1 tick to exercise `now < expiresAt`, `now === expiresAt`, and `now > expiresAt` both before cache reads and during in-flight fetches. |

## Bounds and assumptions

**Verified bound:**

- 3 concurrent request fibers (`r1`, `r2`, `r3`), each running `RestClient.send` (up to one 401 discard-and-retry per fiber, unbounded `accessToken` waiter retries on fetcher interruption).
- 4 initial configurations:
  1. Cold cache (`none`), finite token lifetime (`lifetime=1`), discrete clock `0..2`.
  2. Pre-warmed cache (`fresh(T0, expiresAt=1)`), finite token lifetime (`lifetime=1`), discrete clock `0..2`.
  3. Cold cache (`none`), zero token lifetime (`expiresIn=0 -> lifetime=0`), discrete clock `0..1`.
  4. Cold cache (`none`), non-expiring token (`expiresIn=undefined -> lifetime=Infinity`), clock `0`.
- Total explored state space (under exact $S_3$ fiber symmetry + canonical live token/Deferred renumbering): 80,202 states, 352,651 transitions.

**Assumptions and what is NOT covered:**

- **Same-tick `Clock` and `Ref.modify`:** Reading `Clock.currentTimeMillis` (`token-cache.ts:69`) and executing `Ref.modify(cache, stepOf(now, claim))` (`token-cache.ts:73`) are modeled as observing the same discrete clock tick. No async I/O separates those two lines; wall-clock drift between cache lookup and HTTP transmission is absorbed by `MAX_SKEW_MS` and the 401 retry path.
- **Effect v4 runtime primitives:** Assumes Effect v4 guarantees atomic `Ref.modify` / `Ref.update` / `Ref.set`, non-interruption inside `Effect.uninterruptibleMask` (outside `restore`) and inside `Effect.onExit`, and clean waiter termination when externally interrupted during `Effect.exit(Deferred.await(...))` (Effect v4 keeps `_interruptedCause` armed and re-interrupts at `setInterruptibleTrue` / `restore`).
- **Distinct minted tokens:** Assumes each successful `fetchGrant` returns a fresh token identifier (`T1`, `T2`, ...). If an OAuth2 server re-issues the exact same token string across two grants, a delayed 401 for that string legitimately identifies the same token.
- **Out of scope:** 4+ concurrent fibers, `expiryOf` skew arithmetic (`token-cache.property.test.ts`), `RestClient` outer retry schedules (`Effect.retry`), request throttling (`nextSlot`), redirect handling, cross-origin credential stripping (`client.oauth2.test.ts`), token response schema decoding, and secret redaction.

## Workflow when changing covered code

1. **Check whether your change touches covered files (committed or uncommitted):**
   ```sh
   git diff e2a80355447195abd4cf2ea4f40d928ebd37764d -- \
     packages/rest/src/token-cache.ts \
     packages/rest/src/client.ts
   ```
2. **Sync the model to your code change:** If you changed `TokenState`, `stepOf`, `settle`, `accessToken`, `discardToken`, `credentialsFor`, or the 401 retry path in `send`, update `scripts/model-check.mjs` so every atomic step, interruptibility boundary, and branch matches the new code.
3. **Run the checker and variant proofs:**
   ```sh
   node .agents/skills/rest-token-cache-protocol/scripts/model-check.mjs
   node .agents/skills/rest-token-cache-protocol/scripts/model-check.mjs --verify-variants
   ```
4. **Tell a real bug from a modeling error:**
   - Walk the shortest counterexample step by step against the real lines in `packages/rest/src/token-cache.ts` and `packages/rest/src/client.ts`.
   - If every step in the trace can happen in real execution, it is a real protocol bug: add a failing test in `packages/rest/src/token-cache.property.test.ts`, `packages/rest/src/client.token-sharing.property.test.ts`, or `packages/rest/src/client.oauth2.test.ts` and fix the implementation. Never weaken an invariant to make a real bug pass.
   - If a step in the trace is impossible in the real code (an over-approximation in the model), tighten that transition guard in `scripts/model-check.mjs` and note the exact code line that forbids it.
5. **Update the sync commit:** Only move the `Sync commit` below forward after confirming `scripts/model-check.mjs` accurately models the covered files at the new commit and both commands above exit `0`. Use `/maintain-formal-verification-skill` to reconcile drift after changes that skipped this check.

## Coverage record

- **Sync commit:** `e2a80355447195abd4cf2ea4f40d928ebd37764d`
- **Covered files and functions:**
  - `packages/rest/src/token-cache.ts`: `TokenState` (`:8-11`), `Step` (`:13-16`), `expiryOf` (`:26-34`), `stepOf` (`:38-48`), `settle` (`:50-62`), `accessToken` (`:64-95`), `discardToken` (`:97-98`).
  - `packages/rest/src/client.ts`: `credentialsFor` (`:197-217`), `sendOnce` (`:224-257`), `send` (`:259-270`).
