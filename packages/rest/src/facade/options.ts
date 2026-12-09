import { Predicate } from "effect";

import type { Auth } from "../auth.ts";
import { fetchProblem, redacted } from "../client.ts";
import type { RestOptions } from "../types.ts";

const requirePositive = (label: string, value: number | undefined) => {
  if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
    throw new TypeError(`${label} must be a positive number, got ${String(value)}.`);
  }
};

const requireNonNegative = (label: string, value: number | undefined) => {
  if (value !== undefined && !(Number.isFinite(value) && value >= 0)) {
    throw new TypeError(`${label} must be zero or more, got ${String(value)}.`);
  }
};

export const requireInteger = (label: string, value: number | undefined, minimum: 0 | 1) => {
  if (value !== undefined && !(Number.isSafeInteger(value) && value >= minimum)) {
    throw new TypeError(`${label} must be an integer of ${minimum} or more, got ${String(value)}.`);
  }
};

const CREDENTIAL_MODES: ReadonlySet<string> = new Set(["basic", "body"]);

const RESERVED_TOKEN_FIELDS = new Set(["grant_type", "scope", "client_id", "client_secret"]);

export const requireNonEmpty = (label: string, value: string) => {
  if (!(Predicate.isString(value) && value.length > 0)) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
};

const validateAuth = (auth: Auth | undefined) => {
  if (auth?.type !== "oauth2-client-credentials") {
    return;
  }

  if (!URL.canParse(auth.tokenUrl)) {
    throw new TypeError(`auth.tokenUrl must be an absolute URL, got "${auth.tokenUrl}".`);
  }

  const tokenUrl = new URL(auth.tokenUrl);
  const problem = fetchProblem(tokenUrl);

  if (problem !== undefined) {
    throw new TypeError(`auth.tokenUrl ${problem}: ${redacted(tokenUrl)}`);
  }

  requireNonEmpty("auth.clientId", auth.clientId);
  requireNonEmpty("auth.clientSecret", auth.clientSecret);

  if (auth.credentials !== undefined && !CREDENTIAL_MODES.has(auth.credentials)) {
    throw new TypeError(
      `auth.credentials must be "basic" or "body", got ${JSON.stringify(auth.credentials)}.`,
    );
  }

  const reserved = Object.keys(auth.params ?? {}).find((name) => RESERVED_TOKEN_FIELDS.has(name));

  if (reserved !== undefined) {
    throw new TypeError(
      `auth.params must not set "${reserved}", which datatap sets from the other auth options.`,
    );
  }
};

export const validateOptions = (options: RestOptions, urlLabel: string) => {
  if (!URL.canParse(options.baseUrl)) {
    throw new TypeError(`${urlLabel} must be an absolute URL, got "${options.baseUrl}".`);
  }

  const problem = fetchProblem(new URL(options.baseUrl));

  if (problem !== undefined) {
    throw new TypeError(`${urlLabel} ${problem}: ${redacted(new URL(options.baseUrl))}`);
  }

  validateAuth(options.auth);
  requireInteger("concurrency", options.concurrency, 1);
  requirePositive("requestsPerSecond", options.requestsPerSecond);
  requireInteger("retry.maxRetries", options.retry?.maxRetries, 0);
  requireNonNegative("retry.baseDelayMs", options.retry?.baseDelayMs);
  requireNonNegative("retry.maxDelayMs", options.retry?.maxDelayMs);
};
