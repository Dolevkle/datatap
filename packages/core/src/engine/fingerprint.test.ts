import { describe, expect, it } from "vite-plus/test";

import { canonicalJson, fingerprint } from "./fingerprint.ts";

describe("canonicalJson", () => {
  it("sorts object keys and drops undefined fields", () => {
    expect(canonicalJson({ b: 1, a: [true, null], skip: undefined })).toBe(
      '{"a":[true,null],"b":1}',
    );
  });

  it("encodes dates, bigints, maps and non-JSON values deterministically", () => {
    expect(
      canonicalJson([new Date("2026-01-01T00:00:00.000Z"), 5n, new Map([["k", 1]]), undefined]),
    ).toBe('["2026-01-01T00:00:00.000Z",5n,{"k":1},null]');
  });
});

describe("fingerprint", () => {
  it("is stable regardless of key order", () => {
    expect(fingerprint({ a: 1, b: 2 })).toBe(fingerprint({ b: 2, a: 1 }));
  });

  it("differs for different values", () => {
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }));
  });

  it("is a 16 character hex string", () => {
    expect(fingerprint("x")).toMatch(/^[\da-f]{16}$/);
  });
});
