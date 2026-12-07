#!/usr/bin/env node

const INVARIANTS = [
  "SingleFlight",
  "NoStuckWaiters",
  "NoStaleDiscard",
  "NoExpiredTokenServedFromCache",
  "NoOrphanFetchingState",
  "NoSpuriousWaiterInterrupt",
];

const VARIANTS = {
  baseline: {
    description:
      "Faithful model of packages/rest/src/token-cache.ts and RestClient 401 retry in packages/rest/src/client.ts (3 concurrent fibers, discrete clock, uninterruptibleMask claim+onExit(settle), waiter retry on interrupt, guarded discardToken).",
    expectedFailure: null,
  },
  "interruptible-claim-before-settle": {
    description:
      "Broken variant (pre-89614c4 bug): Ref.modify runs outside uninterruptibleMask, allowing fiber interruption between claiming fetching and installing onExit(settle).",
    expectedFailure: "NoOrphanFetchingState",
  },
  "skip-deferred-done-on-failure": {
    description:
      "Broken variant: settle resets cache to NONE on non-success exit but skips Deferred.done(claim, exit).",
    expectedFailure: "NoStuckWaiters",
  },
  "unconditional-discard": {
    description:
      "Broken variant: discardToken resets fresh state to NONE without checking state.token === token.",
    expectedFailure: "NoStaleDiscard",
  },
  "discard-during-fetch": {
    description:
      "Broken variant: discardToken calls Ref.set(cache, NONE) without checking state.kind === 'fresh'.",
    expectedFailure: "NoStaleDiscard",
  },
  "no-waiter-retry-on-interrupt": {
    description:
      "Broken variant: waiter returns yield* shared without looping when Exit.hasInterrupts(shared).",
    expectedFailure: "NoSpuriousWaiterInterrupt",
  },
  "allow-concurrent-fetch": {
    description:
      "Broken variant: stepOf launches a second fetch instead of waiting when state.kind === 'fetching'.",
    expectedFailure: "SingleFlight",
  },
  "inclusive-expiry-check": {
    description:
      "Broken variant: stepOf checks now <= state.expiresAt instead of now < state.expiresAt.",
    expectedFailure: "NoExpiredTokenServedFromCache",
  },
};

const PERMS_3 = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

const cloneFiber = (f) => ({
  id: f.id,
  pc: f.pc,
  retried: f.retried,
  selfInterrupted: f.selfInterrupted,
  token: f.token,
  claimId: f.claimId,
  fetchedAt: f.fetchedAt,
  fetchExit: f.fetchExit,
  fetchedToken: f.fetchedToken,
  waitingOn: f.waitingOn,
});

const cloneDeferreds = (deferreds) => {
  const out = {};
  for (const [k, v] of Object.entries(deferreds)) {
    out[k] = { outcome: v.outcome, token: v.token };
  }
  return out;
};

const cloneCache = (c) => {
  if (c.kind === "none") {return { kind: "none" };}
  if (c.kind === "fresh") {
    return { kind: "fresh", token: c.token, expiresAt: c.expiresAt };
  }
  return { kind: "fetching", deferredId: c.deferredId };
};

const cloneState = (s) => ({
  clock: s.clock,
  maxClock: s.maxClock,
  grantLifetime: s.grantLifetime,
  cache: cloneCache(s.cache),
  deferreds: cloneDeferreds(s.deferreds),
  nextTokenId: s.nextTokenId,
  nextDeferredId: s.nextDeferredId,
  staleDiscardViolation: s.staleDiscardViolation,
  expiredCacheHitViolation: s.expiredCacheHitViolation,
  fibers: [cloneFiber(s.fibers[0]), cloneFiber(s.fibers[1]), cloneFiber(s.fibers[2])],
});

const pruneDeferreds = (s) => {
  const live = new Set();
  if (s.cache.kind === "fetching") {
    live.add(s.cache.deferredId);
  }
  for (const f of s.fibers) {
    if (f.claimId !== null) {live.add(f.claimId);}
    if (f.waitingOn !== null) {live.add(f.waitingOn);}
  }
  for (const key of Object.keys(s.deferreds)) {
    if (!live.has(Number(key))) {
      delete s.deferreds[key];
    }
  }
};

const PC_CODE = {
  ACCESS_STEP: "A",
  PRE_FETCH_UNMASKED: "U",
  FETCH_GRANT: "G",
  SETTLE_REF: "R",
  SETTLE_DEFERRED: "S",
  AWAIT_DEFERRED: "W",
  SEND_HTTP: "H",
  DISCARD_TOKEN: "C",
  DONE: "D",
  FAILED: "X",
  INTERRUPTED: "I",
};

const encodePerm = (s, perm) => {
  const tokIds = [];
  const mapTok = (t) => {
    if (t === null) {return "";}
    let idx = tokIds.indexOf(t);
    if (idx === -1) {
      idx = tokIds.length;
      tokIds.push(t);
    }
    return String(idx + 1);
  };

  const defIds = [];
  const mapDef = (d) => {
    if (d === null) {return "";}
    let idx = defIds.indexOf(d);
    if (idx === -1) {
      idx = defIds.length;
      defIds.push(d);
    }
    return String(idx + 1);
  };

  let cacheStr;
  if (s.cache.kind === "none") {
    cacheStr = "N";
  } else if (s.cache.kind === "fresh") {
    const exp =
      s.cache.expiresAt === Infinity
        ? "I"
        : s.cache.expiresAt < s.clock
          ? "P"
          : String(s.cache.expiresAt);
    cacheStr = `F:${mapTok(s.cache.token)}:${exp}`;
  } else {
    cacheStr = `P:${mapDef(s.cache.deferredId)}`;
  }

  let fibersStr = "";
  for (let i = 0; i < 3; i += 1) {
    const f = s.fibers[perm[i]];
    const code = PC_CODE[f.pc];
    if (f.pc === "DONE" || f.pc === "FAILED") {
      fibersStr += `#${code}`;
    } else if (f.pc === "INTERRUPTED") {
      fibersStr += `#${code}${f.selfInterrupted ? 1 : 0}`;
    } else {
      fibersStr += `#${code}|${f.retried ? 1 : 0}|${mapTok(f.token)}|${mapDef(f.claimId)}|${f.fetchedAt ?? ""}|${f.fetchExit ?? ""}|${mapTok(f.fetchedToken)}|${mapDef(f.waitingOn)}`;
    }
  }

  let defsStr = "";
  for (let i = 0; i < defIds.length; i += 1) {
    const d = s.deferreds[defIds[i]];
    defsStr += `,${d.outcome === null ? "_" : d.outcome[0]}:${mapTok(d.token)}`;
  }

  const flags = `${s.staleDiscardViolation !== null ? 1 : 0}${s.expiredCacheHitViolation !== null ? 1 : 0}`;
  return `${s.clock}#${cacheStr}#${flags}${fibersStr}#${defsStr}`;
};

const stateKey = (s) => {
  let best = encodePerm(s, PERMS_3[0]);
  for (let i = 1; i < PERMS_3.length; i += 1) {
    const candidate = encodePerm(s, PERMS_3[i]);
    if (candidate < best) {
      best = candidate;
    }
  }
  return best;
};

const isTerminal = (pc) => pc === "DONE" || pc === "FAILED" || pc === "INTERRUPTED";

const isLiveOwnerForCache = (f, deferredId) =>
  f.claimId === deferredId &&
  (f.pc === "PRE_FETCH_UNMASKED" || f.pc === "FETCH_GRANT" || f.pc === "SETTLE_REF");

const isLiveOwnerForDeferred = (f, deferredId) =>
  f.claimId === deferredId &&
  (f.pc === "PRE_FETCH_UNMASKED" ||
    f.pc === "FETCH_GRANT" ||
    f.pc === "SETTLE_REF" ||
    f.pc === "SETTLE_DEFERRED");

const checkInvariants = (s, hasOutgoingEdges) => {
  const violations = [];

  const inFlight = s.fibers.filter((f) => f.pc === "FETCH_GRANT");
  if (inFlight.length > 1) {
    violations.push({
      invariant: "SingleFlight",
      detail: `${inFlight.length} concurrent fetchGrant calls in flight (${inFlight.map((f) => f.id).join(", ")}).`,
    });
  }

  if (s.cache.kind === "fetching") {
    const dId = s.cache.deferredId;
    const owner = s.fibers.find((f) => isLiveOwnerForCache(f, dId));
    if (owner === undefined) {
      violations.push({
        invariant: "NoOrphanFetchingState",
        detail: `Cache is stuck in fetching(d${dId}) with no live owner fiber executing fetchGrant or settle.`,
      });
    }
  }

  const stuckWaiters = [];
  for (const f of s.fibers) {
    if (f.pc === "AWAIT_DEFERRED") {
      const dId = f.waitingOn;
      const d = s.deferreds[dId];
      const resolved = d !== undefined && d.outcome !== null;
      if (!resolved) {
        const owner = s.fibers.find((o) => isLiveOwnerForDeferred(o, dId));
        if (owner === undefined || !hasOutgoingEdges) {
          stuckWaiters.push(`${f.id}->d${dId}`);
        }
      }
    }
  }
  if (stuckWaiters.length > 0) {
    violations.push({
      invariant: "NoStuckWaiters",
      detail: `Waiter fiber(s) [${stuckWaiters.join(", ")}] blocked on unresolved Deferred with no active owner to settle it.`,
    });
  }

  if (s.staleDiscardViolation !== null) {
    violations.push({
      invariant: "NoStaleDiscard",
      detail: s.staleDiscardViolation,
    });
  }

  if (s.expiredCacheHitViolation !== null) {
    violations.push({
      invariant: "NoExpiredTokenServedFromCache",
      detail: s.expiredCacheHitViolation,
    });
  }

  const spuriousInterrupts = s.fibers.filter((f) => f.pc === "INTERRUPTED" && !f.selfInterrupted);
  if (spuriousInterrupts.length > 0) {
    violations.push({
      invariant: "NoSpuriousWaiterInterrupt",
      detail: `Uninterrupted waiter fiber(s) [${spuriousInterrupts.map((f) => f.id).join(", ")}] exited with Interrupt propagated from another fiber's cancelled fetch.`,
    });
  }

  return violations;
};

const nextTransitions = (state, variant) => {
  const results = [];
  const anyActive = state.fibers.some((f) => !isTerminal(f.pc));

  if (anyActive && state.clock < state.maxClock) {
    const next = cloneState(state);
    next.clock += 1;
    results.push({
      action: `clock: tick ${state.clock} -> ${next.clock}`,
      state: next,
    });
  }

  for (let fi = 0; fi < 3; fi += 1) {
    const f = state.fibers[fi];
    if (isTerminal(f.pc)) {continue;}

    const pushNext = (label, mutate) => {
      const next = cloneState(state);
      mutate(next, next.fibers[fi]);
      pruneDeferreds(next);
      results.push({ action: `${f.id}: ${label}`, state: next });
    };

    switch (f.pc) {
      case "ACCESS_STEP": {
        pushNext("interrupted before uninterruptibleMask", (_ns, nf) => {
          nf.selfInterrupted = true;
          nf.pc = "INTERRUPTED";
        });

        const now = state.clock;
        const c = state.cache;
        const isFreshHit =
          c.kind === "fresh" &&
          (variant === "inclusive-expiry-check" ? now <= c.expiresAt : now < c.expiresAt);

        if (isFreshHit) {
          pushNext(
            `accessToken -> stepOf(now=${now}) -> use T${c.token} (expiresAt=${c.expiresAt})`,
            (ns, nf) => {
              if (!(c.expiresAt > now)) {
                ns.expiredCacheHitViolation = `${nf.id} received expired cached token T${c.token} (expiresAt=${c.expiresAt} <= now=${now}).`;
              }
              nf.token = c.token;
              nf.pc = "SEND_HTTP";
            },
          );
        } else if (c.kind === "fetching" && variant !== "allow-concurrent-fetch") {
          pushNext(`accessToken -> stepOf(now=${now}) -> wait(d${c.deferredId})`, (_ns, nf) => {
            nf.waitingOn = c.deferredId;
            nf.pc = "AWAIT_DEFERRED";
          });
        } else {
          const dId = state.nextDeferredId;
          const labelSuffix =
            variant === "interruptible-claim-before-settle"
              ? " [UNMASKED before onExit(settle)]"
              : " [uninterruptibleMask -> restore(fetchGrant) + onExit(settle)]";
          pushNext(
            `accessToken -> stepOf(now=${now}) -> fetch(d${dId})${labelSuffix}`,
            (ns, nf) => {
              ns.nextDeferredId += 1;
              ns.cache = { kind: "fetching", deferredId: dId };
              ns.deferreds[dId] = { outcome: null, token: null };
              nf.claimId = dId;
              nf.fetchedAt = now;
              nf.pc =
                variant === "interruptible-claim-before-settle"
                  ? "PRE_FETCH_UNMASKED"
                  : "FETCH_GRANT";
            },
          );
        }
        break;
      }

      case "PRE_FETCH_UNMASKED": {
        pushNext(`attach onExit(settle(d${f.claimId})) and enter fetchGrant`, (_ns, nf) => {
          nf.pc = "FETCH_GRANT";
        });
        pushNext(`interrupted BEFORE onExit(settle(d${f.claimId})) attached`, (_ns, nf) => {
          nf.selfInterrupted = true;
          nf.claimId = null;
          nf.fetchedAt = null;
          nf.pc = "INTERRUPTED";
        });
        break;
      }

      case "FETCH_GRANT": {
        const tokId = state.nextTokenId;
        pushNext(`restore(fetchGrant) succeeds -> T${tokId}`, (ns, nf) => {
          ns.nextTokenId += 1;
          nf.fetchExit = "success";
          nf.fetchedToken = tokId;
          nf.pc = "SETTLE_REF";
        });
        pushNext("restore(fetchGrant) fails (FetchError)", (_ns, nf) => {
          nf.fetchExit = "fail";
          nf.fetchedToken = null;
          nf.pc = "SETTLE_REF";
        });
        pushNext("restore(fetchGrant) interrupted (AbortSignal / Fiber.interrupt)", (_ns, nf) => {
          nf.selfInterrupted = true;
          nf.fetchExit = "interrupt";
          nf.fetchedToken = null;
          nf.pc = "SETTLE_REF";
        });
        break;
      }

      case "SETTLE_REF": {
        if (f.fetchExit === "success") {
          const expiresAt =
            state.grantLifetime === Infinity ? Infinity : f.fetchedAt + state.grantLifetime;
          pushNext(
            `onExit(settle) -> Ref.set(fresh(T${f.fetchedToken}, expiresAt=${expiresAt}))`,
            (ns, nf) => {
              ns.cache = { kind: "fresh", token: nf.fetchedToken, expiresAt };
              nf.pc = "SETTLE_DEFERRED";
            },
          );
        } else if (variant === "skip-deferred-done-on-failure") {
          pushNext(
            `onExit(settle) -> Ref.set(NONE) [BROKEN: skips Deferred.done(d${f.claimId})]`,
            (ns, nf) => {
              ns.cache = { kind: "none" };
              nf.claimId = null;
              nf.fetchedAt = null;
              nf.pc = nf.fetchExit === "fail" ? "FAILED" : "INTERRUPTED";
              nf.fetchExit = null;
            },
          );
        } else {
          pushNext(`onExit(settle) -> Ref.set(NONE) [${f.fetchExit}]`, (ns, nf) => {
            ns.cache = { kind: "none" };
            nf.pc = "SETTLE_DEFERRED";
          });
        }
        break;
      }

      case "SETTLE_DEFERRED": {
        const dId = f.claimId;
        const exitKind = f.fetchExit;
        pushNext(
          `onExit(settle) -> Deferred.done(d${dId}, ${exitKind === "success" ? `Success(T${f.fetchedToken})` : exitKind})`,
          (ns, nf) => {
            if (ns.deferreds[dId] !== undefined) {
              ns.deferreds[dId] = { outcome: exitKind, token: nf.fetchedToken };
            }
            nf.claimId = null;
            nf.fetchedAt = null;
            nf.fetchExit = null;
            if (exitKind === "success") {
              nf.token = nf.fetchedToken;
              nf.fetchedToken = null;
              nf.pc = "SEND_HTTP";
            } else if (exitKind === "fail") {
              nf.pc = "FAILED";
            } else {
              nf.pc = "INTERRUPTED";
            }
          },
        );
        break;
      }

      case "AWAIT_DEFERRED": {
        pushNext(`interrupted while awaiting Deferred.await(d${f.waitingOn})`, (_ns, nf) => {
          nf.selfInterrupted = true;
          nf.waitingOn = null;
          nf.pc = "INTERRUPTED";
        });

        const d = state.deferreds[f.waitingOn];
        if (d !== undefined && d.outcome !== null) {
          if (d.outcome === "success") {
            pushNext(`Deferred.await(d${f.waitingOn}) -> Success(T${d.token})`, (_ns, nf) => {
              nf.waitingOn = null;
              nf.token = d.token;
              nf.pc = "SEND_HTTP";
            });
          } else if (d.outcome === "fail") {
            pushNext(`Deferred.await(d${f.waitingOn}) -> Failure(FetchError)`, (_ns, nf) => {
              nf.waitingOn = null;
              nf.pc = "FAILED";
            });
          } else if (variant === "no-waiter-retry-on-interrupt") {
            pushNext(
              `Deferred.await(d${f.waitingOn}) -> Interrupt [BROKEN: propagates without retry]`,
              (_ns, nf) => {
                nf.waitingOn = null;
                nf.pc = "INTERRUPTED";
              },
            );
          } else {
            pushNext(
              `Deferred.await(d${f.waitingOn}) -> Interrupt -> loop and retry accessToken`,
              (_ns, nf) => {
                nf.waitingOn = null;
                nf.pc = "ACCESS_STEP";
              },
            );
          }
        }
        break;
      }

      case "SEND_HTTP": {
        pushNext(`interrupted during sendOnce(T${f.token})`, (_ns, nf) => {
          nf.selfInterrupted = true;
          nf.token = null;
          nf.pc = "INTERRUPTED";
        });
        pushNext(`sendOnce(T${f.token}) -> 200 OK`, (_ns, nf) => {
          nf.token = null;
          nf.pc = "DONE";
        });
        if (!f.retried) {
          pushNext(
            `sendOnce(T${f.token}) -> 401 Unauthorized (enter discard + retry)`,
            (_ns, nf) => {
              nf.pc = "DISCARD_TOKEN";
            },
          );
        } else {
          pushNext(
            `sendOnce(T${f.token}) -> 401 Unauthorized (already retried -> return 401)`,
            (_ns, nf) => {
              nf.token = null;
              nf.pc = "DONE";
            },
          );
        }
        break;
      }

      case "DISCARD_TOKEN": {
        pushNext(`interrupted before discardToken(T${f.token})`, (_ns, nf) => {
          nf.selfInterrupted = true;
          nf.token = null;
          nf.pc = "INTERRUPTED";
        });
        pushNext(`discardToken(cache, T${f.token}) and retry sendOnce`, (ns, nf) => {
          const prev = ns.cache;
          const sentTok = nf.token;
          if (variant === "discard-during-fetch") {
            ns.cache = { kind: "none" };
          } else if (variant === "unconditional-discard") {
            if (prev.kind === "fresh") {
              ns.cache = { kind: "none" };
            }
          } else if (prev.kind === "fresh" && prev.token === sentTok) {
            ns.cache = { kind: "none" };
          }

          if (prev.kind === "fresh" && prev.token !== sentTok && ns.cache.kind === "none") {
            ns.staleDiscardViolation = `${nf.id} called discardToken(T${sentTok}) and evicted newer fresh token T${prev.token}.`;
          } else if (prev.kind === "fetching" && ns.cache.kind !== "fetching") {
            ns.staleDiscardViolation = `${nf.id} called discardToken(T${sentTok}) and cleared active fetching(d${prev.deferredId}) state.`;
          }

          nf.token = null;
          nf.retried = true;
          nf.pc = "ACCESS_STEP";
        });
        break;
      }
    }
  }

  return results;
};

const makeFiber = (id) => ({
  id,
  pc: "ACCESS_STEP",
  retried: false,
  selfInterrupted: false,
  token: null,
  claimId: null,
  fetchedAt: null,
  fetchExit: null,
  fetchedToken: null,
  waitingOn: null,
});

const buildInitialConfigs = () => [
  {
    label: "cold cache, finite expiry (lifetime=1, maxClock=2, 3 fibers)",
    initialState: {
      clock: 0,
      maxClock: 2,
      grantLifetime: 1,
      cache: { kind: "none" },
      deferreds: {},
      nextTokenId: 1,
      nextDeferredId: 1,
      staleDiscardViolation: null,
      expiredCacheHitViolation: null,
      fibers: [makeFiber("r1"), makeFiber("r2"), makeFiber("r3")],
    },
  },
  {
    label: "pre-warmed fresh(T0, expiresAt=1), finite expiry (lifetime=1, maxClock=2, 3 fibers)",
    initialState: {
      clock: 0,
      maxClock: 2,
      grantLifetime: 1,
      cache: { kind: "fresh", token: 0, expiresAt: 1 },
      deferreds: {},
      nextTokenId: 1,
      nextDeferredId: 1,
      staleDiscardViolation: null,
      expiredCacheHitViolation: null,
      fibers: [makeFiber("r1"), makeFiber("r2"), makeFiber("r3")],
    },
  },
  {
    label: "cold cache, zero expiry (expiresIn=0 -> lifetime=0, maxClock=1, 3 fibers)",
    initialState: {
      clock: 0,
      maxClock: 1,
      grantLifetime: 0,
      cache: { kind: "none" },
      deferreds: {},
      nextTokenId: 1,
      nextDeferredId: 1,
      staleDiscardViolation: null,
      expiredCacheHitViolation: null,
      fibers: [makeFiber("r1"), makeFiber("r2"), makeFiber("r3")],
    },
  },
  {
    label: "cold cache, infinite expiry (expiresIn=undefined, maxClock=0, 3 fibers)",
    initialState: {
      clock: 0,
      maxClock: 0,
      grantLifetime: Infinity,
      cache: { kind: "none" },
      deferreds: {},
      nextTokenId: 1,
      nextDeferredId: 1,
      staleDiscardViolation: null,
      expiredCacheHitViolation: null,
      fibers: [makeFiber("r1"), makeFiber("r2"), makeFiber("r3")],
    },
  },
];

const reconstructTrace = (nodes, idx) => {
  const steps = [];
  let cur = idx;
  while (cur !== -1) {
    const node = nodes[cur];
    if (node.action !== null) {
      steps.push({ action: node.action, state: node.state });
    }
    cur = node.parent;
  }
  steps.reverse();
  return steps;
};

const formatCache = (c) => {
  if (c.kind === "none") {return "none";}
  if (c.kind === "fresh") {
    return `fresh(T${c.token},exp=${c.expiresAt === Infinity ? "inf" : c.expiresAt})`;
  }
  return `fetching(d${c.deferredId})`;
};

const formatFiber = (f) => {
  const extra = [];
  if (f.token !== null) {extra.push(`tok=T${f.token}`);}
  if (f.claimId !== null) {extra.push(`claim=d${f.claimId}`);}
  if (f.waitingOn !== null) {extra.push(`wait=d${f.waitingOn}`);}
  if (f.retried) {extra.push("retried");}
  return `${f.id}=${f.pc}${extra.length > 0 ? `(${extra.join(",")})` : ""}`;
};

const formatStateSummary = (s) =>
  `t=${s.clock} cache=${formatCache(s.cache)} ${s.fibers.map(formatFiber).join(" ")}`;

const checkVariant = (variant) => {
  const startMs = performance.now();
  const configs = buildInitialConfigs();
  let totalStates = 0;
  let totalTransitions = 0;
  let shortestFailure = null;

  for (const config of configs) {
    const visited = new Set();
    const nodes = [];
    const initKey = stateKey(config.initialState);
    visited.add(initKey);
    nodes.push({ state: config.initialState, parent: -1, action: null, depth: 0 });

    let head = 0;

    while (head < nodes.length) {
      const nodeIdx = head;
      head += 1;
      const node = nodes[nodeIdx];

      if (shortestFailure !== null && node.depth >= shortestFailure.trace.length) {
        break;
      }

      const edges = nextTransitions(node.state, variant);
      const violations = checkInvariants(node.state, edges.length > 0);
      if (violations.length > 0) {
        const trace = reconstructTrace(nodes, nodeIdx);
        if (shortestFailure === null || trace.length < shortestFailure.trace.length) {
          shortestFailure = {
            config: config.label,
            violations,
            trace,
            finalState: node.state,
          };
        }
        break;
      }

      totalTransitions += edges.length;

      for (const edge of edges) {
        const key = stateKey(edge.state);
        if (!visited.has(key)) {
          visited.add(key);
          nodes.push({
            state: edge.state,
            parent: nodeIdx,
            action: edge.action,
            depth: node.depth + 1,
          });
        }
      }
    }

    totalStates += visited.size;
  }

  const elapsedMs = Math.round(performance.now() - startMs);

  return {
    variant,
    passed: shortestFailure === null,
    configsChecked: configs.length,
    totalStates,
    totalTransitions,
    elapsedMs,
    failure: shortestFailure,
  };
};

const printResult = (res, showTrace = true) => {
  const status = res.passed ? "PASS" : "FAIL";
  console.log(
    `${status} [${res.variant}] configs=${res.configsChecked} states=${res.totalStates} transitions=${res.totalTransitions} time=${res.elapsedMs}ms`,
  );

  if (res.passed) {
    console.log(`  Invariants verified: ${INVARIANTS.join(", ")}`);
    return;
  }

  for (const v of res.failure.violations) {
    console.log(`  Violated: ${v.invariant} — ${v.detail}`);
  }
  console.log(`  Config:   ${res.failure.config}`);
  if (showTrace) {
    console.log(`  Shortest counterexample (${res.failure.trace.length} steps):`);
    res.failure.trace.forEach((step, idx) => {
      console.log(`    ${idx + 1}. ${step.action}`);
      console.log(`       -> ${formatStateSummary(step.state)}`);
    });
  }
};

const main = () => {
  const args = process.argv.slice(2);

  if (args.includes("--list-variants")) {
    for (const [name, info] of Object.entries(VARIANTS)) {
      console.log(`${name} (expected: ${info.expectedFailure ?? "PASS"}): ${info.description}`);
    }
    process.exit(0);
  }

  if (args.includes("--verify-variants")) {
    let allMatched = true;
    const summary = [];

    for (const [name, info] of Object.entries(VARIANTS)) {
      const res = checkVariant(name);
      const primaryViolation = res.failure?.violations[0]?.invariant ?? null;
      const violatedSet = new Set(
        res.failure === null ? [] : res.failure.violations.map((v) => v.invariant),
      );
      const matched =
        info.expectedFailure === null
          ? res.passed
          : !res.passed && violatedSet.has(info.expectedFailure);

      if (!matched) {
        allMatched = false;
      }

      summary.push({
        variant: name,
        expected: info.expectedFailure ?? "PASS",
        actual: res.passed ? "PASS" : primaryViolation,
        matched,
        states: res.totalStates,
        transitions: res.totalTransitions,
        elapsedMs: res.elapsedMs,
        steps: res.failure === null ? 0 : res.failure.trace.length,
      });

      printResult(res, true);
      console.log("");
    }

    console.log("Variant proof summary:");
    for (const row of summary) {
      const mark = row.matched ? "OK" : "MISMATCH";
      const detail =
        row.expected === "PASS"
          ? `states=${row.states} transitions=${row.transitions}`
          : `caught ${row.expected} in ${row.steps} steps`;
      console.log(`  ${mark.padEnd(8)} ${row.variant.padEnd(36)} ${detail} (${row.elapsedMs}ms)`);
    }

    process.exit(allMatched ? 0 : 1);
  }

  const variantFlagIdx = args.indexOf("--variant");
  const variant = variantFlagIdx !== -1 ? args[variantFlagIdx + 1] : "baseline";

  if (!variant || !(variant in VARIANTS)) {
    console.error(
      `Unknown variant "${variant ?? ""}". Available: ${Object.keys(VARIANTS).join(", ")}`,
    );
    process.exit(2);
  }

  const res = checkVariant(variant);
  printResult(res, true);
  process.exit(res.passed ? 0 : 1);
};

main();
