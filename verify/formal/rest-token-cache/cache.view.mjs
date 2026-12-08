export const title = "The token cache, with two requests that need a token";

const waiting = (v) => Object.values(v.pc).filter((pc) => pc === "awaitDeferred").length;

export const state = (v) =>
  v.cacheKind === "fresh"
    ? "A token is cached"
    : v.cacheKind === "none"
      ? "No token"
      : waiting(v) === 0
        ? "One request fetches a token"
        : "One request fetches a token, the other waits for it";

export const group = (v) => v.cacheKind;

export const colors = { none: "tan", fetching: "yellow", fresh: "teal" };

const STEP = {
  ClaimFetch: "a request finds no usable token and starts the fetch",
  WaitForFetch: "the other request finds the fetch and waits",
  Interrupted: "the waiting request is interrupted, the fetch goes on",
  DiscardToken: "the API answered 401 for the cached token",
  AllTerminal: "every request ended",
};

export const step = (action, _from, to) => {
  const name = action.replace(/\(.*$/, "");

  if (name === "SettleRef") {
    return to.cacheKind === "fresh"
      ? "the fetch succeeds, the token is cached before a waiter wakes"
      : "the fetch fails or is interrupted, the cache is cleared before a waiter wakes";
  }

  return STEP[name] ?? action;
};
