import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { normalizeIdentifier } from "./naming.ts";

const Identifier = Schema.Union([
  Schema.String,
  Schema.String.check(
    Schema.isPattern(
      /^(?:[A-Z]{1,3}|[a-z]{1,4}|[0-9]|[_ .-]|[а-яА-Я]|[α-ωΑ-Ω]|\u00e9|e\u0301|\u0130|\u00df|\u01c5|\u212a){0,6}$/u,
    ),
  ),
]);

const LowercaseWord = Schema.String.check(
  Schema.isPattern(/^(?:(?:[a-z]|[а-я]|[α-ω]|[א-ת]|[一-龥])[\u0301\u0308]?|[0-9]){1,6}$/u),
);

describe("normalizeIdentifier", () => {
  it.prop("gives the same name when applied to its own output", [Identifier], ([identifier]) => {
    const normalized = normalizeIdentifier(identifier);

    expect(normalizeIdentifier(normalized)).toBe(normalized);
  });

  it.prop(
    "keeps lowercase letters and digits of any script, NFC-normalized, so distinct words stay distinct",
    [LowercaseWord],
    ([word]) => {
      const composed = word.normalize("NFC");

      expect(normalizeIdentifier(word)).toBe(/^\d/.test(composed) ? `_${composed}` : composed);
    },
  );
});
