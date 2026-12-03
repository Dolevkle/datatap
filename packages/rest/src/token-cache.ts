import { Clock, Effect, Option, SynchronizedRef } from "effect";

interface CachedToken {
  readonly token: string;
  readonly expiresAt: number;
}

interface Grant {
  readonly token: string;
  readonly expiresIn: number | undefined;
}

export type TokenCache = SynchronizedRef.SynchronizedRef<Option.Option<CachedToken>>;

const MAX_SKEW_MS = 60_000;

export const makeTokenCache = (): TokenCache => SynchronizedRef.makeUnsafe(Option.none());

export const expiryOf = (fetchedAt: number, expiresInSeconds: number | undefined) => {
  if (expiresInSeconds === undefined) {
    return Number.POSITIVE_INFINITY;
  }

  const lifetime = expiresInSeconds * 1000;

  return fetchedAt + lifetime - Math.min(MAX_SKEW_MS, lifetime / 2);
};

export const accessToken = <E>(cache: TokenCache, fetchGrant: Effect.Effect<Grant, E>) =>
  SynchronizedRef.modifyEffect(
    cache,
    Effect.fnUntraced(function* (cached: Option.Option<CachedToken>) {
      const now = yield* Clock.currentTimeMillis;

      if (Option.isSome(cached) && now < cached.value.expiresAt) {
        return [cached.value.token, cached] as const;
      }

      const grant = yield* fetchGrant;
      const fresh = { token: grant.token, expiresAt: expiryOf(now, grant.expiresIn) };

      return [fresh.token, Option.some(fresh)] as const;
    }),
  );

export const discardToken = (cache: TokenCache, token: string) =>
  SynchronizedRef.update(
    cache,
    Option.filter((cached) => cached.token !== token),
  );
