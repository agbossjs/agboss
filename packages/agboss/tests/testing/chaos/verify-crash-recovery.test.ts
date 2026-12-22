import { beforeEach, describe, expect, it } from "vitest";
import type { Class } from "../../../src/components/injection.js";
import { execute } from "../../helpers/flow.js";
import { CrashRecoveryViolationError } from "../../../src/testing/chaos/chaos-errors.js";
import type {
  CrashRecoveryContext,
  VerifyCrashRecoveryOptions,
} from "../../../src/testing/chaos/chaos-types.js";
import { verifyCrashRecovery } from "../../../src/testing/chaos/verify-crash-recovery.js";
import { runScenario } from "../../../src/testing/chaos/chaos-scenario.js";
import type { ArmedSeam } from "../../../src/testing/chaos/seam-gate.js";
import { seconds } from "../../../src/units/index.js";
import {
  ChaosShopApplication,
  chaosStops,
  chaosWorld,
  DeclineWorkflowStart,
  LookWorkflowStart,
  OrderWorkflowStart,
  PauseWorkflowStart,
  resetChaosBugs,
  resetChaosWorld,
} from "./fixtures/chaos-shop.application.js";

/** #1623 AC4, AC5 — a takeover at every Idempotency seam, at $0, in process. */

beforeEach(resetChaosBugs);

const setup = (context: CrashRecoveryContext): void => {
  resetChaosWorld(context.recordSideEffect);
};

/** The options of a run of `start` for the order `o-1`. */
const optionsOf = (start: Class): VerifyCrashRecoveryOptions => ({
  setup,
  execute: ({ app }) => execute(app, start, { orderId: "o-1" }, { threadId: "t-1" }),
});
const ORDER = optionsOf(OrderWorkflowStart);
const DECLINE = optionsOf(DeclineWorkflowStart);
const LOOK = optionsOf(LookWorkflowStart);
const PAUSE = optionsOf(PauseWorkflowStart);

/** The violation `work` rejects with. */
async function violationOf(work: Promise<unknown>): Promise<CrashRecoveryViolationError> {
  const error: unknown = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof CrashRecoveryViolationError))
    throw new Error(`expected a CrashRecoveryViolationError, got ${String(error)}`);
  return error;
}

describe("verifyCrashRecovery", () => {
  it("proves once-only execution across runOnce and sendOnce seams", async () => {
    const recovered: string[] = [];
    const report = await verifyCrashRecovery(ChaosShopApplication, {
      ...ORDER,
      assertRecovered: (output) => {
        recovered.push(output.finish);
        expect(chaosWorld.charges.size).toBeLessThanOrEqual(1);
      },
    });
    expect(report.discoveredSeams).toEqual([
      { kind: "runOnce", name: "reserve", occurrence: 1 },
      { kind: "sendOnce", name: "charge", occurrence: 1 },
    ]);
    expect(report.scenariosRun).toBe(3);
    expect(report.scenarios.map((one) => one.faultPhase)).toEqual([
      "after-fenced-write-zombie-takeover",
      "after-intent-before-send-takeover",
      "after-send-before-complete-takeover",
    ]);
    for (const scenario of report.scenarios) {
      expect(scenario.zombieFenced).toBe(true);
      expect(scenario.takeoverToken).toBeGreaterThan(scenario.primaryToken);
      expect(scenario.executeCallCount).toBe(1);
      expect(scenario.outputMatchesBaseline).toBe(true);
      expect(scenario.sideEffectCounts).toEqual({ "reserve:o-1": 1, "charge:o-1": 1 });
    }
    const [, intent, sent] = report.scenarios;
    expect(intent?.reconcileCallCount).toBe(1);
    expect(sent?.reconcileCallCount).toBe(1);
    expect(recovered).toEqual(Array(3).fill("chaos-order-paid-workflow-finish"));
    expect(report.baselineFinish).toBe("chaos-order-paid-workflow-finish");
  });

  it("proves a side path's undo fenced across a takeover", async () => {
    const report = await verifyCrashRecovery(ChaosShopApplication, DECLINE);
    expect(report.discoveredSeams.map((seam) => seam.name)).toEqual(["hold", "release"]);
    expect(report.scenarios.every((one) => one.zombieFenced)).toBe(true);
  });
});

describe("verifyCrashRecovery sabotage", () => {
  it("catches a side effect outside any fence", async () => {
    chaosWorld.bugs.unfencedReceipt = true;
    const error = await violationOf(verifyCrashRecovery(ChaosShopApplication, ORDER));
    expect(error.code).toBe("chaos.duplicate-side-effect");
    expect(error.message).toMatch(/side effect "receipt:o-1" happened 2 times, 1 in the clean run/);
    expect(error.site?.seam.name).toBe("charge");
  });

  it("catches a reconcile that sends twice", async () => {
    chaosWorld.bugs.brokenReconcile = true;
    const error = await violationOf(
      verifyCrashRecovery(ChaosShopApplication, {
        ...ORDER,
        seams: ["charge"],
      }),
    );
    expect(error.code).toBe("chaos.duplicate-side-effect");
    expect(error.site?.faultPhase).toBe("after-send-before-complete-takeover");
    expect(error.message).toMatch(/sendOnce "charge" sent 2 times, 1 in the clean run/);
  });

  it("catches an undo run twice", async () => {
    chaosWorld.bugs.unfencedRefund = true;
    const error = await violationOf(verifyCrashRecovery(ChaosShopApplication, DECLINE));
    expect(error.code).toBe("chaos.duplicate-side-effect");
    expect(error.message).toMatch(/refund-mail:h-o-1/);
    expect(error.site?.seam.name).toBe("release");
  });

  it("fails closed when no seam is reached", async () => {
    const error = await violationOf(verifyCrashRecovery(ChaosShopApplication, LOOK));
    expect(error.code).toBe("chaos.no-idempotency-seams");
    expect(error.message).toBe(
      "[chaos.no-idempotency-seams]: the clean run reached 0 Idempotency seam(s): nothing would be verified — protect the effect with Idempotency.runOnce / sendOnce, or pass allowZeroSeams: true",
    );
    const unknown = await violationOf(
      verifyCrashRecovery(ChaosShopApplication, { ...ORDER, seams: ["refund", "ship"] }),
    );
    expect(unknown.message).toBe(
      "[chaos.no-idempotency-seams]: the clean run reached 2 Idempotency seam(s), none of refund, ship: nothing would be verified — protect the effect with Idempotency.runOnce / sendOnce, or pass allowZeroSeams: true",
    );
    chaosStops.count = 0;
    // no setup of its own: the run needs none
    const allowed = await verifyCrashRecovery(ChaosShopApplication, {
      execute: LOOK.execute,
      allowZeroSeams: true,
    });
    expect(allowed.scenariosRun).toBe(0);
    // the clean run's two instances were closed
    expect(chaosStops.count).toBe(2);
  });

  it("holds only the seams named, and discovers them all", async () => {
    const report = await verifyCrashRecovery(ChaosShopApplication, { ...ORDER, seams: ["charge"] });
    expect(report.discoveredSeams.map((seam) => seam.name)).toEqual(["reserve", "charge"]);
    expect(report.scenarios.map((one) => one.seam.name)).toEqual(["charge", "charge"]);
  });
});

describe("verifyCrashRecovery's choreography", () => {
  const atReserve: ArmedSeam = {
    seam: { kind: "runOnce", name: "reserve", occurrence: 1 },
    phase: "after-fenced-write-zombie-takeover",
  };
  const elapsedOf = async (
    options: VerifyCrashRecoveryOptions,
    armed = atReserve,
    wait?: number,
  ) => {
    const scenario = await runScenario(ChaosShopApplication, options, armed, wait);
    const started = new Date("2026-01-05T09:00:00Z").getTime();
    return scenario.run.environment.clock.now().getTime() - started;
  };

  it("moves the clock only until the other instance ended the tree", async () => {
    expect(await elapsedOf(ORDER)).toBeLessThan(seconds(240));
  });

  it("moves it the whole takeover bound for a tree that rests at a pause, and checks it without an output", async () => {
    expect(await elapsedOf(PAUSE)).toBe(seconds(240));
    const recovered: unknown[] = [];
    const report = await verifyCrashRecovery(ChaosShopApplication, {
      ...PAUSE,
      assertRecovered: (output) => {
        recovered.push(output);
      },
    });
    expect(report.baselineStatus).toBe("paused");
    expect(report).not.toHaveProperty("baselineFinish");
    // no output to hand over: a paused tree is not asserted as recovered
    expect(recovered).toEqual([]);
    expect(
      report.scenarios.map((one) => [one.seam.name, one.zombieFenced, one.outputMatchesBaseline]),
    ).toEqual([["reserve", true, false]]);
  });

  it("fails a seam the primary never reached", async () => {
    const second = { ...atReserve, seam: { ...atReserve.seam, occurrence: 2 } };
    await expect(runScenario(ChaosShopApplication, ORDER, second)).rejects.toThrow(
      '[chaos.seam-not-reached] at runOnce "reserve" #2 (after-fenced-write-zombie-takeover): the primary\'s execution ended before it reached the seam',
    );
    const stuck: VerifyCrashRecoveryOptions = {
      setup,
      execute: () => new Promise<never>(() => undefined),
    };
    await expect(runScenario(ChaosShopApplication, stuck, atReserve, 50)).rejects.toThrow(
      '[chaos.seam-not-reached] at runOnce "reserve" #1 (after-fenced-write-zombie-takeover): the primary never reached the seam within 50 ms of real time',
    );
  });
});
