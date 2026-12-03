import { Clock, Deferred, Effect, Exit, Ref } from "effect";

interface Grant {
  readonly token: string;
  readonly expiresIn: number | undefined;
}

type TokenState<E> =
  | { readonly kind: "none" }
  | { readonly kind: "fresh"; readonly token: string; readonly expiresAt: number }
  | { readonly kind: "fetching"; readonly outcome: Deferred.Deferred<string, E> };

type Step<E> =
  | { readonly kind: "use"; readonly token: string }
  | { readonly kind: "wait"; readonly outcome: Deferred.Deferred<string, E> }
  | { readonly kind: "fetch" };

export type TokenCache<E> = Ref.Ref<TokenState<E>>;

const MAX_SKEW_MS = 60_000;

const NONE = { kind: "none" } as const;

export const makeTokenCache = <E>(): TokenCache<E> => Ref.makeUnsafe<TokenState<E>>(NONE);

export const expiryOf = (fetchedAt: number, expiresInSeconds: number | undefined) => {
  if (expiresInSeconds === undefined) {
    return Number.POSITIVE_INFINITY;
  }

  const lifetime = expiresInSeconds * 1000;

  return fetchedAt + lifetime - Math.min(MAX_SKEW_MS, lifetime / 2);
};

const tokenOf = (grant: Grant) => grant.token;

const stepOf =
  <E>(now: number, claim: Deferred.Deferred<string, E>) =>
  (state: TokenState<E>): readonly [Step<E>, TokenState<E>] => {
    if (state.kind === "fresh" && now < state.expiresAt) {
      return [{ kind: "use", token: state.token }, state];
    }

    return state.kind === "fetching"
      ? [{ kind: "wait", outcome: state.outcome }, state]
      : [{ kind: "fetch" }, { kind: "fetching", outcome: claim }];
  };

export const accessToken = Effect.fnUntraced(function* <E>(
  cache: TokenCache<E>,
  fetchGrant: Effect.Effect<Grant, E>,
) {
  for (;;) {
    const now = yield* Clock.currentTimeMillis;
    const claim = Deferred.makeUnsafe<string, E>();
    const step = yield* Ref.modify(cache, stepOf(now, claim));

    if (step.kind === "use") {
      return step.token;
    }

    if (step.kind === "fetch") {
      const grant = yield* fetchGrant.pipe(
        Effect.onExit((exit) =>
          Ref.set(
            cache,
            Exit.isSuccess(exit)
              ? {
                  kind: "fresh",
                  token: exit.value.token,
                  expiresAt: expiryOf(now, exit.value.expiresIn),
                }
              : NONE,
          ).pipe(Effect.andThen(Deferred.done(claim, Exit.map(exit, tokenOf)))),
        ),
      );

      return grant.token;
    }

    const shared = yield* Effect.exit(Deferred.await(step.outcome));

    if (!Exit.hasInterrupts(shared)) {
      return yield* shared;
    }
  }
});

export const discardToken = <E>(cache: TokenCache<E>, token: string) =>
  Ref.update(cache, (state) => (state.kind === "fresh" && state.token === token ? NONE : state));
