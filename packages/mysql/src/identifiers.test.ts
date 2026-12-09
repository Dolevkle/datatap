import { describe, expect, it } from "vite-plus/test";

import { identifier, quote } from "./identifiers.ts";

describe("identifiers", () => {
  it("keeps names up to 64 characters and quotes them in backticks", () => {
    expect(identifier("a".repeat(64))).toBe("a".repeat(64));
    expect(quote("we`ird")).toBe("`we``ird`");
    expect(quote('we"ird')).toBe('`we"ird`');
  });

  it("shortens longer names to 64 characters with a stable hash suffix", () => {
    const long = "x".repeat(80);

    expect(identifier(long)).toHaveLength(64);
    expect(identifier(long)).toBe(identifier(long));
    expect(identifier(long)).not.toBe(identifier(`${"x".repeat(79)}y`));
  });

  it("measures the 64 limit in characters, not bytes", () => {
    const cyrillic = "я".repeat(64);
    const shortened = identifier("я".repeat(65));

    expect(identifier(cyrillic)).toBe(cyrillic);
    expect(shortened).toHaveLength(64);
    expect(shortened).toBe(`${"я".repeat(55)}_${shortened.slice(-8)}`);
    expect(shortened).not.toBe(identifier(`${"я".repeat(64)}ю`));
  });

  it("counts a character outside the Basic Multilingual Plane once", () => {
    const astral = "🙂".repeat(64);

    expect(identifier(astral)).toBe(astral);
    expect(Array.from(identifier("🙂".repeat(65)))).toHaveLength(64);
  });
});
