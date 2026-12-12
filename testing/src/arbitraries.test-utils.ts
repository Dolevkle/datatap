import { Schema } from "effect";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const MAX_INT64 = 2n ** 63n - 1n;

const MIN_INT64 = -(2n ** 63n);

export const Int64 = Schema.Struct({
  power: intBetween(0, 63),
  offset: intBetween(-2, 2),
  negative: Schema.Boolean,
});

export const toInt64 = ({ power, offset, negative }: typeof Int64.Type) => {
  const magnitude = 2n ** BigInt(power) + BigInt(offset);
  const value = negative ? -magnitude : magnitude;

  if (value > MAX_INT64) {
    return MAX_INT64;
  }

  return value < MIN_INT64 ? MIN_INT64 : value;
};

const WellFormed = Schema.String.check(
  Schema.makeFilter((text: string) => text.isWellFormed() && !text.includes("\0")),
);

export const AdversarialText = Schema.Union([
  WellFormed,
  Schema.Literals(["'", '"', "\\", "?", "$1", ";", "--", "/*", "\n", "\t", "é", "日本", "🙂", ""]),
]);

const DiffRecord = Schema.Struct({
  id: intBetween(0, 5),
  cursor: intBetween(0, 20),
  flag: Schema.optionalKey(Schema.Boolean),
  note: Schema.optionalKey(Schema.Union([Schema.Literals(["a", "b"]), intBetween(0, 3)])),
  extra: Schema.optionalKey(Schema.Literals(["x", "y"])),
});

const DiffRecords = Schema.Array(DiffRecord).check(Schema.isMaxLength(5));

const scenarioFields = {
  incremental: Schema.Literals(["cursor", "none"]),
  batchSize: intBetween(1, 3),
  seed: DiffRecords,
  next: DiffRecords,
  fullRefresh: Schema.Boolean,
  failNext: Schema.Boolean,
  failAt: intBetween(0, 5),
};

const Operation = Schema.Struct({ id: intBetween(0, 4), deleted: Schema.Boolean });

export const DeleteScenario = Schema.Struct({
  batchSize: intBetween(1, 3),
  runs: Schema.Array(Schema.Array(Operation).check(Schema.isMaxLength(6))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(3),
  ),
});

const SpelledOperation = Schema.Struct({
  instant: intBetween(0, 1),
  offsetMinutes: Schema.Literals([0, 60, -300, 330]),
  deleted: Schema.Boolean,
});

export const SpelledKeyScenario = Schema.Struct({
  batchSize: intBetween(1, 4),
  textKey: Schema.Boolean,
  runs: Schema.Array(Schema.Array(SpelledOperation).check(Schema.isMaxLength(6))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2),
  ),
});

export const MergeScenario = Schema.Struct({
  write: Schema.Literals(["append", "replace", "merge"]),
  ...scenarioFields,
});

export const AppendOnlyScenario = Schema.Struct({
  write: Schema.Literals(["append", "replace"]),
  ...scenarioFields,
});

export type DifferentialScenario = typeof MergeScenario.Type;
