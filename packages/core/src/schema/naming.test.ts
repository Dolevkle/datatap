import { describe, expect, it } from "vite-plus/test";

import { nestedIdentifier, normalizeIdentifier, requireName, variantIdentifier } from "./naming.ts";

describe("normalizeIdentifier", () => {
  it.each([
    ["id", "id"],
    ["createdAt", "created_at"],
    ["HTTPServer", "http_server"],
    ["Created At", "created_at"],
    ["user-name", "user_name"],
    ["a__b", "a_b"],
    ["_id", "_id"],
    ["trailing_", "trailing"],
    ["2fa", "_2fa"],
    ["!!!", "_"],
    ["имя", "имя"],
    ["Фамилия", "фамилия"],
    ["café", "café"],
    ["cafe\u0301", "café"],
    ["名前", "名前"],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeIdentifier(input)).toBe(expected);
  });
});

describe("derived identifiers", () => {
  it("joins nested fields with a double underscore", () => {
    expect(nestedIdentifier("author", "displayName")).toBe("author__display_name");
  });

  it("names variant columns after the column and type", () => {
    expect(variantIdentifier("price", "text")).toBe("price__v_text");
  });
});

describe("requireName", () => {
  it("returns a non-empty name", () => {
    expect(requireName("resource", "issues")).toBe("issues");
  });

  it("rejects a blank name", () => {
    expect(() => requireName("resource", "  ")).toThrow("A resource needs a non-empty name.");
  });
});
