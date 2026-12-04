import { describe, expect, it } from "vite-plus/test";

import { identifier, quote } from "./identifiers.ts";

describe("identifiers", () => {
  it("keeps names up to 63 characters and quotes them", () => {
    expect(identifier("a".repeat(63))).toBe("a".repeat(63));
    expect(quote('we"ird')).toBe('"we""ird"');
  });

  it("shortens longer names to 63 characters with a stable hash suffix", () => {
    const long = "x".repeat(80);

    expect(identifier(long)).toHaveLength(63);
    expect(identifier(long)).toBe(identifier(long));
    expect(identifier(long)).not.toBe(identifier(`${"x".repeat(79)}y`));
  });

  it("measures the 63 limit in UTF-8 bytes, not characters", () => {
    const cyrillic = "я".repeat(40);
    const shortened = identifier(cyrillic);

    expect(identifier("я".repeat(31))).toBe("я".repeat(31));
    expect(new TextEncoder().encode(shortened).length).toBeLessThanOrEqual(63);
    expect(shortened).toBe(`${"я".repeat(27)}_${shortened.slice(-8)}`);
    expect(shortened).not.toBe(identifier(`${"я".repeat(39)}ю`));
  });
});
