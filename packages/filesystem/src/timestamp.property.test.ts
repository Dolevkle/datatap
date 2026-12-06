import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { fromEpochMicros, toEpochMicros } from "./timestamp.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Instant = Schema.Struct({
  seconds: intBetween(-62_135_596_800, 4_102_444_800),
  micros: intBetween(0, 999_999),
  offsetMinutes: Schema.Literals([0, -300, -210, 60, 345, 840]),
  separator: Schema.Literals(["T", " "]),
});

const twoDigits = (value: number) => String(value).padStart(2, "0");

const spell = ({ seconds, micros, offsetMinutes, separator }: typeof Instant.Type) => {
  const local = new Date((seconds + offsetMinutes * 60) * 1000)
    .toISOString()
    .slice(0, 19)
    .replace("T", separator);
  const minutes = Math.abs(offsetMinutes);
  const zone =
    offsetMinutes === 0
      ? "Z"
      : `${offsetMinutes < 0 ? "-" : "+"}${twoDigits(Math.floor(minutes / 60))}:${twoDigits(minutes % 60)}`;

  return `${local}.${String(micros).padStart(6, "0")}${zone}`;
};

describe("toEpochMicros", () => {
  it.prop("reads the instant of an ISO timestamp in any offset", [Instant], ([instant]) => {
    expect(toEpochMicros(spell(instant))).toBe(
      BigInt(instant.seconds) * 1_000_000n + BigInt(instant.micros),
    );
  });

  it("drops digits past microseconds and reads a missing fraction as zero", () => {
    expect(toEpochMicros("1970-01-01T00:00:01.123456789Z")).toBe(1_123_456n);
    expect(toEpochMicros("1970-01-01T00:01Z")).toBe(60_000_000n);
  });

  it("returns undefined for text that is not an ISO timestamp", () => {
    expect(toEpochMicros("yesterday")).toBeUndefined();
  });
});

describe("fromEpochMicros", () => {
  it.prop(
    "spells an instant in UTC with six fraction digits that toEpochMicros reads back",
    [Instant],
    ([instant]) => {
      const micros = BigInt(instant.seconds) * 1_000_000n + BigInt(instant.micros);
      const spelled = fromEpochMicros(micros);

      expect({ spelled, micros: toEpochMicros(spelled) }).toStrictEqual({
        spelled: spell({ ...instant, offsetMinutes: 0, separator: "T" }),
        micros,
      });
    },
  );
});
