---- MODULE RestTokenCache ----
EXTENDS Naturals

CONSTANTS Fibers, NoFiber, Lifetime, MaxClock, Warm, Variant

VARIABLES clock, cacheKind, cacheToken, cacheExpires, cacheOwner, pc, retried, selfInterrupted,
          token, fetchedAt, fetchExit, waitingOn, delivered, deliveredToken, staleDiscard,
          expiredHit

vars == <<clock, cacheKind, cacheToken, cacheExpires, cacheOwner, pc, retried, selfInterrupted,
          token, fetchedAt, fetchExit, waitingOn, delivered, deliveredToken, staleDiscard,
          expiredHit>>

cache == <<cacheKind, cacheToken, cacheExpires, cacheOwner>>
flags == <<staleDiscard, expiredHit>>
waits == <<waitingOn, delivered, deliveredToken>>

Is(variant) == Variant = variant
Terminal == {"done", "failed", "interrupted"}
WarmToken == <<NoFiber, TRUE>>
NoToken == <<NoFiber, FALSE>>
MintedBy(f) == <<f, retried[f]>>

Init ==
  /\ clock = 0
  /\ cacheKind = IF Warm THEN "fresh" ELSE "none"
  /\ cacheToken = IF Warm THEN WarmToken ELSE NoToken
  /\ cacheExpires = IF Warm THEN 1 ELSE 0
  /\ cacheOwner = NoFiber
  /\ pc = [f \in Fibers |-> "accessStep"]
  /\ retried = [f \in Fibers |-> FALSE]
  /\ selfInterrupted = [f \in Fibers |-> FALSE]
  /\ token = [f \in Fibers |-> NoToken]
  /\ fetchedAt = [f \in Fibers |-> 0]
  /\ fetchExit = [f \in Fibers |-> "none"]
  /\ waitingOn = [f \in Fibers |-> NoFiber]
  /\ delivered = [f \in Fibers |-> "none"]
  /\ deliveredToken = [f \in Fibers |-> NoToken]
  /\ staleDiscard = FALSE
  /\ expiredHit = FALSE

Goto(f, next) == pc' = [pc EXCEPT ![f] = next]

SetCache(kind, held, expires, owner) ==
  /\ cacheKind' = kind
  /\ cacheToken' = held
  /\ cacheExpires' = expires
  /\ cacheOwner' = owner

Ends(f, next, interruptedItself) ==
  /\ Goto(f, next)
  /\ selfInterrupted' = [selfInterrupted EXCEPT ![f] = next = "interrupted" /\ interruptedItself]
  /\ retried' = [retried EXCEPT ![f] = FALSE]
  /\ token' = [token EXCEPT ![f] = NoToken]
  /\ fetchedAt' = [fetchedAt EXCEPT ![f] = 0]
  /\ fetchExit' = [fetchExit EXCEPT ![f] = "none"]
  /\ waitingOn' = [waitingOn EXCEPT ![f] = NoFiber]

EndsWithoutWaiting(f, next, interruptedItself) ==
  /\ Ends(f, next, interruptedItself)
  /\ UNCHANGED <<delivered, deliveredToken>>

Tick ==
  /\ clock < MaxClock
  /\ \E f \in Fibers : pc[f] \notin Terminal
  /\ clock' = clock + 1
  /\ UNCHANGED <<cache, pc, retried, selfInterrupted, token, fetchedAt, fetchExit, waits, flags>>

Interrupted(f) ==
  /\ pc[f] \in {"accessStep", "preFetchUnmasked", "awaitDeferred", "sendHttp", "discardToken"}
  /\ Ends(f, "interrupted", TRUE)
  /\ delivered' = [delivered EXCEPT ![f] = "none"]
  /\ deliveredToken' = [deliveredToken EXCEPT ![f] = NoToken]
  /\ UNCHANGED <<clock, cache, flags>>

FreshHit ==
  /\ cacheKind = "fresh"
  /\ IF Is("inclusive-expiry-check") THEN clock <= cacheExpires ELSE clock < cacheExpires

UseCachedToken(f) ==
  /\ pc[f] = "accessStep"
  /\ FreshHit
  /\ token' = [token EXCEPT ![f] = cacheToken]
  /\ expiredHit' = (expiredHit \/ ~(cacheExpires > clock))
  /\ Goto(f, "sendHttp")
  /\ UNCHANGED <<clock, cache, retried, selfInterrupted, fetchedAt, fetchExit, waits, staleDiscard>>

WaitForFetch(f) ==
  /\ pc[f] = "accessStep"
  /\ ~FreshHit
  /\ cacheKind = "fetching"
  /\ ~Is("allow-concurrent-fetch")
  /\ waitingOn' = [waitingOn EXCEPT ![f] = cacheOwner]
  /\ Goto(f, "awaitDeferred")
  /\ UNCHANGED <<clock, cache, retried, selfInterrupted, token, fetchedAt, fetchExit, delivered,
                 deliveredToken, flags>>

ClaimFetch(f) ==
  /\ pc[f] = "accessStep"
  /\ ~FreshHit
  /\ cacheKind # "fetching" \/ Is("allow-concurrent-fetch")
  /\ SetCache("fetching", NoToken, 0, f)
  /\ fetchedAt' = [fetchedAt EXCEPT ![f] = clock]
  /\ Goto(f, IF Is("interruptible-claim-before-settle") THEN "preFetchUnmasked" ELSE "fetchGrant")
  /\ UNCHANGED <<clock, retried, selfInterrupted, token, fetchExit, waits, flags>>

AttachSettle(f) ==
  /\ pc[f] = "preFetchUnmasked"
  /\ Goto(f, "fetchGrant")
  /\ UNCHANGED <<clock, cache, retried, selfInterrupted, token, fetchedAt, fetchExit, waits, flags>>

FetchGrantEnds(f, exit) ==
  /\ pc[f] = "fetchGrant"
  /\ fetchExit' = [fetchExit EXCEPT ![f] = exit]
  /\ Goto(f, "settleRef")
  /\ UNCHANGED <<clock, cache, retried, selfInterrupted, token, fetchedAt, waits, flags>>

FetchGrantSucceeds(f) == FetchGrantEnds(f, "success")
FetchGrantFails(f) == FetchGrantEnds(f, "fail")
FetchGrantInterrupted(f) == FetchGrantEnds(f, "interrupt")

EndOf(exit) == IF exit = "fail" THEN "failed" ELSE "interrupted"

SettleRef(f) ==
  /\ pc[f] = "settleRef"
  /\ IF fetchExit[f] = "success"
       THEN SetCache("fresh", MintedBy(f), fetchedAt[f] + Lifetime, NoFiber)
       ELSE SetCache("none", NoToken, 0, NoFiber)
  /\ IF fetchExit[f] # "success" /\ Is("skip-deferred-done-on-failure")
       THEN EndsWithoutWaiting(f, EndOf(fetchExit[f]), TRUE)
       ELSE /\ Goto(f, "settleDeferred")
            /\ UNCHANGED <<retried, selfInterrupted, token, fetchedAt, fetchExit, waits>>
  /\ UNCHANGED <<clock, flags>>

Waits(w, f) == pc[w] = "awaitDeferred" /\ waitingOn[w] = f /\ delivered[w] = "none"

SettleDeferred(f) ==
  /\ pc[f] = "settleDeferred"
  /\ delivered' = [w \in Fibers |-> IF Waits(w, f) THEN fetchExit[f] ELSE delivered[w]]
  /\ deliveredToken' = [w \in Fibers |->
       IF Waits(w, f) /\ fetchExit[f] = "success" THEN MintedBy(f) ELSE deliveredToken[w]]
  /\ IF fetchExit[f] = "success"
       THEN /\ token' = [token EXCEPT ![f] = MintedBy(f)]
            /\ fetchedAt' = [fetchedAt EXCEPT ![f] = 0]
            /\ fetchExit' = [fetchExit EXCEPT ![f] = "none"]
            /\ Goto(f, "sendHttp")
            /\ UNCHANGED <<retried, selfInterrupted, waitingOn>>
       ELSE Ends(f, EndOf(fetchExit[f]), TRUE)
  /\ UNCHANGED <<clock, cache, flags>>

AwaitReturns(f) ==
  /\ pc[f] = "awaitDeferred"
  /\ delivered[f] # "none"
  /\ delivered' = [delivered EXCEPT ![f] = "none"]
  /\ deliveredToken' = [deliveredToken EXCEPT ![f] = NoToken]
  /\ CASE delivered[f] = "success" ->
            /\ token' = [token EXCEPT ![f] = deliveredToken[f]]
            /\ waitingOn' = [waitingOn EXCEPT ![f] = NoFiber]
            /\ Goto(f, "sendHttp")
            /\ UNCHANGED <<retried, selfInterrupted, fetchedAt, fetchExit>>
       [] delivered[f] = "fail" -> Ends(f, "failed", FALSE)
       [] delivered[f] = "interrupt" /\ Is("no-waiter-retry-on-interrupt") ->
            Ends(f, "interrupted", FALSE)
       [] OTHER ->
            /\ waitingOn' = [waitingOn EXCEPT ![f] = NoFiber]
            /\ Goto(f, "accessStep")
            /\ UNCHANGED <<retried, selfInterrupted, token, fetchedAt, fetchExit>>
  /\ UNCHANGED <<clock, cache, flags>>

SendReturns(f) ==
  /\ pc[f] = "sendHttp"
  /\ EndsWithoutWaiting(f, "done", FALSE)
  /\ UNCHANGED <<clock, cache, flags>>

SendGets401(f) ==
  /\ pc[f] = "sendHttp"
  /\ ~retried[f]
  /\ Goto(f, "discardToken")
  /\ UNCHANGED <<clock, cache, retried, selfInterrupted, token, fetchedAt, fetchExit, waits, flags>>

Discards(f) ==
  CASE Is("discard-during-fetch") -> TRUE
    [] Is("unconditional-discard") -> cacheKind = "fresh"
    [] OTHER -> cacheKind = "fresh" /\ cacheToken = token[f]

DiscardToken(f) ==
  /\ pc[f] = "discardToken"
  /\ IF Discards(f) THEN SetCache("none", NoToken, 0, NoFiber) ELSE UNCHANGED cache
  /\ staleDiscard' = (staleDiscard \/ (Discards(f) /\ (cacheKind = "fetching"
                        \/ (cacheKind = "fresh" /\ cacheToken # token[f]))))
  /\ retried' = [retried EXCEPT ![f] = TRUE]
  /\ token' = [token EXCEPT ![f] = NoToken]
  /\ Goto(f, "accessStep")
  /\ UNCHANGED <<clock, selfInterrupted, fetchedAt, fetchExit, waits, expiredHit>>

AllTerminal == (\A f \in Fibers : pc[f] \in Terminal) /\ UNCHANGED vars

Next ==
  \/ Tick
  \/ \E f \in Fibers : Interrupted(f)
  \/ \E f \in Fibers : UseCachedToken(f)
  \/ \E f \in Fibers : WaitForFetch(f)
  \/ \E f \in Fibers : ClaimFetch(f)
  \/ \E f \in Fibers : AttachSettle(f)
  \/ \E f \in Fibers : FetchGrantSucceeds(f)
  \/ \E f \in Fibers : FetchGrantFails(f)
  \/ \E f \in Fibers : FetchGrantInterrupted(f)
  \/ \E f \in Fibers : SettleRef(f)
  \/ \E f \in Fibers : SettleDeferred(f)
  \/ \E f \in Fibers : AwaitReturns(f)
  \/ \E f \in Fibers : SendReturns(f)
  \/ \E f \in Fibers : SendGets401(f)
  \/ \E f \in Fibers : DiscardToken(f)
  \/ AllTerminal

SingleFlight == \A f, g \in Fibers : (pc[f] = "fetchGrant" /\ pc[g] = "fetchGrant") => f = g

NoOrphanFetchingState ==
  cacheKind = "fetching" => pc[cacheOwner] \in {"preFetchUnmasked", "fetchGrant", "settleRef"}

NoStuckWaiters ==
  \A w \in Fibers :
    (pc[w] = "awaitDeferred" /\ delivered[w] = "none") =>
      pc[waitingOn[w]] \in {"preFetchUnmasked", "fetchGrant", "settleRef", "settleDeferred"}

NoStaleDiscard == ~staleDiscard

NoExpiredTokenServedFromCache == ~expiredHit

NoSpuriousWaiterInterrupt == \A f \in Fibers : pc[f] = "interrupted" => selfInterrupted[f]

ChartBound == \A f \in Fibers : pc[f] # "discardToken" /\ ~retried[f]

====
