import { isRetryableKind } from "@datatap/core";
import { Clock, Context, Duration, Effect, Layer, Predicate, Ref, Schedule, Schema } from "effect";

import { authorize } from "./auth.ts";
import { HttpError, RequestError, ResponseError } from "./errors.ts";
import type { JsonValue } from "./json.ts";
import { nextSlot, retryAfterMillis } from "./timing.ts";
import type { ClientOptions } from "./types.ts";

export interface RestRequest {
  readonly url: URL;
  readonly headers: Headers;
  readonly signal: AbortSignal | undefined;
}

export interface RestResponse {
  readonly url: URL;
  readonly headers: Headers;
  readonly body: JsonValue;
}

type FetchError = RequestError | HttpError | ResponseError;

const DEFAULT_RETRY = { maxRetries: 5, baseDelayMs: 500, maxDelayMs: 60_000 };

const EXCERPT_LENGTH = 200;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const MAX_REDIRECTS = 20;

const CROSS_ORIGIN_DROPPED_HEADERS = ["authorization", "cookie", "proxy-authorization"];

const JsonText = Schema.fromJsonString(Schema.Json);

const describe = (cause: unknown) => (Predicate.isError(cause) ? cause.message : String(cause));

const excerptOf = (response: Response) =>
  Effect.tryPromise(() => response.text()).pipe(
    Effect.map((text) => (text === "" ? "" : `: ${text.slice(0, EXCERPT_LENGTH)}`)),
    Effect.orElseSucceed(() => ""),
  );

const isRetryable = (request: RestRequest) => (error: FetchError) =>
  request.signal?.aborted !== true && isRetryableKind(error.kind);

export class RestClient extends Context.Service<
  RestClient,
  { readonly get: (request: RestRequest) => Effect.Effect<RestResponse, FetchError> }
>()("@datatap/rest/RestClient") {
  static readonly layer = (options: ClientOptions, nextAllowedAt: Ref.Ref<number>) =>
    Layer.sync(RestClient, () => {
      const fetchImpl = options.fetch ?? globalThis.fetch;
      const origin = new URL(options.baseUrl).origin;
      const credentialHeaders =
        options.auth?.type === "api-key" && options.auth.location !== "query"
          ? [...CROSS_ORIGIN_DROPPED_HEADERS, options.auth.name]
          : CROSS_ORIGIN_DROPPED_HEADERS;
      const withoutCredentials = (headers: Headers) => {
        const stripped = new Headers(headers);

        for (const name of credentialHeaders) {
          stripped.delete(name);
        }

        return stripped;
      };
      const retry = {
        maxRetries: options.retry?.maxRetries ?? DEFAULT_RETRY.maxRetries,
        baseDelayMs: options.retry?.baseDelayMs ?? DEFAULT_RETRY.baseDelayMs,
        maxDelayMs: options.retry?.maxDelayMs ?? DEFAULT_RETRY.maxDelayMs,
      };
      const maxDelay = Duration.millis(retry.maxDelayMs);
      const interval =
        options.requestsPerSecond === undefined ? undefined : 1000 / options.requestsPerSecond;

      const throttle = Effect.fnUntraced(function* () {
        if (interval === undefined) {
          return;
        }

        const now = yield* Clock.currentTimeMillis;
        const wait = yield* Ref.modify(nextAllowedAt, (at) => {
          const slot = nextSlot(at, now, interval);

          return [slot.wait, slot.nextAllowedAt] as const;
        });

        if (wait > 0) {
          yield* Effect.sleep(Duration.millis(wait));
        }
      });

      const schedule = Schedule.exponential(Duration.millis(retry.baseDelayMs)).pipe(
        Schedule.jittered,
        Schedule.setInputType<FetchError>(),
        Schedule.modifyDelay(({ input, duration }) => {
          const retryAfter = input._tag === "HttpError" ? input.retryAfterMs : undefined;

          return Effect.succeed(
            Duration.min(
              retryAfter === undefined ? duration : Duration.millis(retryAfter),
              maxDelay,
            ),
          );
        }),
      );

      const attempt = Effect.fnUntraced(function* (request: RestRequest) {
        const href = request.url.href;

        const send = Effect.fnUntraced(function* (url: URL, headers: Headers) {
          yield* throttle();

          const target = authorize(options.auth, origin, url, headers);

          return yield* Effect.tryPromise({
            try: (interrupt) =>
              fetchImpl(target.url, {
                headers: target.headers,
                redirect: "manual",
                signal: AbortSignal.any(
                  request.signal === undefined ? [interrupt] : [interrupt, request.signal],
                ),
              }),
            catch: (cause) =>
              new RequestError({
                url: href,
                message: `GET ${url.href} failed: ${describe(cause)}`,
                cause,
              }),
          });
        });

        let url = request.url;
        let headers = request.headers;
        let response = yield* send(url, headers);

        for (let redirects = 0; REDIRECT_STATUSES.has(response.status); redirects += 1) {
          const location = response.headers.get("location");

          if (redirects === MAX_REDIRECTS) {
            return yield* new ResponseError({
              url: href,
              message: `GET ${href} redirected more than ${MAX_REDIRECTS} times.`,
              cause: location,
            });
          }

          if (location === null || !URL.canParse(location, url)) {
            return yield* new ResponseError({
              url: href,
              message: `GET ${url.href} returned ${response.status} without a valid Location header.`,
              cause: location,
            });
          }

          yield* Effect.tryPromise(() => response.body?.cancel() ?? Promise.resolve()).pipe(
            Effect.ignore({
              log: "Warn",
              message: `Discarding the redirect body from ${url.href} failed`,
            }),
          );
          const next = new URL(location, url);

          if (next.origin !== url.origin) {
            headers = withoutCredentials(headers);
          }

          url = next;
          response = yield* send(url, headers);
        }

        if (!response.ok) {
          const now = yield* Clock.currentTimeMillis;
          const excerpt = yield* excerptOf(response);

          return yield* new HttpError({
            url: href,
            status: response.status,
            message: `GET ${href} returned ${response.status} ${response.statusText}${excerpt}`,
            retryAfterMs: retryAfterMillis(response.headers.get("retry-after"), now),
          });
        }

        const text = yield* Effect.tryPromise({
          try: () => response.text(),
          catch: (cause) =>
            new RequestError({
              url: href,
              message: `GET ${href} failed while reading the body: ${describe(cause)}`,
              cause,
            }),
        });
        const body = yield* Schema.decodeEffect(JsonText)(text).pipe(
          Effect.mapError(
            (cause) =>
              new ResponseError({
                url: href,
                message: `GET ${href} did not return valid JSON.`,
                cause,
              }),
          ),
        );
        const result: RestResponse = { url: request.url, headers: response.headers, body };

        return result;
      });

      const get = Effect.fn("RestClient.get")(function* (request: RestRequest) {
        yield* Effect.annotateCurrentSpan({ url: request.url.href });

        return yield* attempt(request).pipe(
          Effect.retry({ schedule, times: retry.maxRetries, while: isRetryable(request) }),
        );
      });

      return RestClient.of({ get });
    });
}
