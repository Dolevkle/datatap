import type { Checker } from "../checker.ts";
import { concurrentRaceStep } from "../filesystem.checks.ts";

type Step = (check: Checker) => void;

const KILLED_JOURNEYS = new Set(["crash", "resume", "windows"]);

const refusedConnection: Step = (check) => {
  check.failed("run", check.run("run"), {
    kind: "transient",
    retryable: true,
    hintIncludes: "server is running",
    outcomes: ["customers:failed", "orders:skipped"],
  });
  check.missing("customers");
  check.missing("orders");
  check.equal("state", check.state, "missing");
};

export const redisSteps: ReadonlyArray<readonly [string, Step]> = [
  ["overlap-concurrent/race", concurrentRaceStep(["Another run committed the same table"])],
  ["destination-failure/refused", refusedConnection],
];

export const redisInvariants = (step: string, check: Checker) => {
  const stages = check.evidence.snapshot.strays.filter((stray) => stray.startsWith("stage:"));

  check.equal(
    "no-unindexed-or-missing-keys",
    check.evidence.snapshot.strays.filter((stray) => !stray.startsWith("stage:")),
    [],
  );

  if (!KILLED_JOURNEYS.has(step.split("/")[0] ?? step)) {
    check.equal("no-leftover-stages", stages, []);
  }
};
