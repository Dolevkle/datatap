import { Effect, Predicate, Ref } from "effect";
import { http, HttpResponse } from "msw/http";

import { oauth2ClientCredentials } from "./auth.ts";
import { RestClient } from "./client.ts";
import { makeTokenCache } from "./token-cache.ts";
import type { RestOptions } from "./types.ts";

export const API = "https://api.example.com";

export const TOKEN_URL = "https://auth.example.com/oauth/token";

export interface TokenCall {
  readonly contentType: string | null;
  readonly accept: string | null;
  readonly authorization: string | null;
  readonly form: ReadonlyArray<readonly [string, string]>;
}

interface ApiCall {
  readonly path: string;
  readonly authorization: string | null;
  readonly status: number;
}

type ExpiresIn = number | string | undefined;

const formDecode = (text: string) => decodeURIComponent(text.replaceAll("+", " "));

export const decodeBasic = (header: string | null) => {
  if (header === null || !header.startsWith("Basic ")) {
    return undefined;
  }

  const bytes = Uint8Array.from(
    atob(header.slice("Basic ".length)),
    (char) => char.codePointAt(0) ?? 0,
  );
  const text = new TextDecoder().decode(bytes);
  const split = text.indexOf(":");

  return [formDecode(text.slice(0, split)), formDecode(text.slice(split + 1))] as const;
};

export const tokenNumber = (authorization: string | null) => {
  const match = /^Bearer tok-(\d+)$/.exec(authorization ?? "");

  return match?.[1] === undefined ? undefined : Number(match[1]);
};

export const tokenEndpoint = (
  respond: (calls: ReadonlyArray<TokenCall>) => Response | Promise<Response>,
) => {
  const calls: Array<TokenCall> = [];
  const handler = http.post(TOKEN_URL, async ({ request }) => {
    const text = await request.clone().text();

    calls.push({
      contentType: request.headers.get("content-type"),
      accept: request.headers.get("accept"),
      authorization: request.headers.get("authorization"),
      form: [...new URLSearchParams(text)],
    });

    return respond(calls);
  });

  return { calls, handler };
};

export const sortedPairs = (pairs: ReadonlyArray<readonly [string, string]>) =>
  pairs.toSorted(([leftKey, leftValue], [rightKey, rightValue]) =>
    `${leftKey}=${leftValue}`.localeCompare(`${rightKey}=${rightValue}`),
  );

export const issuing =
  (expiresIn: ExpiresIn) =>
  (calls: ReadonlyArray<TokenCall>): Response => {
    const access_token = `tok-${calls.length}`;

    return expiresIn === undefined
      ? HttpResponse.json({ access_token, token_type: "Bearer" })
      : HttpResponse.json({ access_token, token_type: "Bearer", expires_in: expiresIn });
  };

export const apiEndpoints = (
  parents: number,
  pages: number,
  accepts: (authorization: string | null, requestNumber: number) => boolean,
) => {
  const calls: Array<ApiCall> = [];

  const answer = (request: Request, body: () => Response) => {
    const authorization = request.headers.get("authorization");
    const accepted = accepts(authorization, calls.length + 1);
    const response = accepted ? body() : new HttpResponse(null, { status: 401 });

    calls.push({
      path: new URL(request.url).pathname + new URL(request.url).search,
      authorization,
      status: response.status,
    });

    return response;
  };

  return {
    calls,
    handlers: [
      http.get(`${API}/parents`, ({ request }) =>
        answer(request, () =>
          HttpResponse.json(Array.from({ length: parents }, (_, index) => ({ id: index + 1 }))),
        ),
      ),
      http.get(`${API}/parents/:id/items`, ({ request, params }) =>
        answer(request, () => {
          const page = Number(new URL(request.url).searchParams.get("page"));

          return HttpResponse.json(
            page <= pages ? [{ id: Number(params["id"]) * 100 + page }] : [],
          );
        }),
      ),
    ],
  };
};

export type Fetch = typeof globalThis.fetch;

export const THINGS = `${API}/things`;

const auth = oauth2ClientCredentials({ tokenUrl: TOKEN_URL, clientId: "id", clientSecret: "s" });

export const getThings = Effect.fnUntraced(function* (signal: AbortSignal) {
  const client = yield* RestClient;

  return yield* client.get({
    request: { method: "GET", url: new URL(THINGS) },
    headers: new Headers(),
    signal,
  });
});

export const newController = () => new AbortController();

export const liveSignal = () => newController().signal;

export const clientLayer = (options: Omit<RestOptions, "baseUrl" | "auth">) =>
  RestClient.layer({ baseUrl: API, auth, ...options }, Ref.makeUnsafe(0), makeTokenCache());

export const urlOf = (input: Parameters<Fetch>[0]) => {
  if (Predicate.isString(input)) {
    return input;
  }

  return "href" in input ? input.href : input.url;
};

export const thingsEndpoint = () => http.get(THINGS, () => HttpResponse.json([{ id: 1 }]));
