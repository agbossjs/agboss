/**
 * #1366: the limits of an `@Application` called directly — a step cap and a hop cap that are no whole number from 1,
 * a timer above its maximum (the message names the field and the value), and the providers' timeouts. The shard
 * `assembly-rules` mutates `limit-rules.ts` whole.
 */
import { describe, expect, it } from "vitest";
import type { ApplicationOptions } from "../../src/application/application.js";
import { limitViolations } from "../../src/application/limit-rules.js";
import { MAX_TIMEOUT, timerProblemOf } from "../../src/units/timer-limits.js";
import type { Milliseconds } from "../../src/units/index.js";

const NAME = "limited-application";
const options = (rest: Partial<ApplicationOptions>): ApplicationOptions => ({
  name: NAME,
  version: "1.0.0",
  workflows: [],
  ...rest,
});
const over = (MAX_TIMEOUT + 1) as Milliseconds;

describe("#1366: limitViolations", () => {
  it("finds nothing when no limit is set, or each is within its range", () => {
    expect(limitViolations(options({}))).toEqual([]);
    expect(
      limitViolations(
        options({
          executionLimits: {
            maxConcurrentSteps: 1,
            shutdownTimeout: MAX_TIMEOUT,
            compensationTimeout: MAX_TIMEOUT,
          },
        }),
      ),
    ).toEqual([]);
  });

  it.each([0, -1, 2.5, Number.NaN, "10"])(
    "maxAnswerTakes %s is refused: a whole number from 1 (#1614)",
    (value) => {
      const limits = { maxAnswerTakes: value } as never;
      expect(limitViolations(options({ executionLimits: limits }))).toEqual([
        expect.objectContaining({
          code: "limits.max-answer-takes-invalid",
          message: `its executionLimits.maxAnswerTakes is ${String(value)}, not a whole number from 1 — @Application({ executionLimits: { maxAnswerTakes: 10 } }) lets this instance try to take 10 answered executions at once`,
        }),
      ]);
      expect(limitViolations(options({ executionLimits: { maxAnswerTakes: 1 } }))).toEqual([]);
    },
  );

  it("names a step cap that is no whole number of steps from 1", () => {
    for (const value of [0, -3, 2.5, Number.NaN]) {
      expect(limitViolations(options({ executionLimits: { maxConcurrentSteps: value } }))).toEqual([
        {
          code: "limits.max-concurrent-steps-invalid",
          message: `its executionLimits.maxConcurrentSteps is ${String(value)}, not a whole number of steps from 1 — @Application({ executionLimits: { maxConcurrentSteps: 32 } }) lets 32 steps of this instance work at once`,
          nodes: [NAME],
        },
      ]);
    }
  });

  it("names a pendingCallWarningAfter that is no positive duration; it is no timer, so it has no maximum", () => {
    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(limitViolations(options({ pendingCallWarningAfter: value as Milliseconds }))).toEqual([
        {
          code: "limits.timeout-invalid",
          message: `its pendingCallWarningAfter is ${String(value)}, not a positive duration — hours(24) is the default`,
          nodes: [NAME],
        },
      ]);
    }
    expect(limitViolations(options({ pendingCallWarningAfter: over }))).toEqual([]);
  });

  it("names the shutdown and the compensation timeout above the maximum, each by its field", () => {
    const shutdown = timerProblemOf("executionLimits.shutdownTimeout", over, MAX_TIMEOUT);
    const compensation = timerProblemOf("executionLimits.compensationTimeout", over, MAX_TIMEOUT);

    expect(
      limitViolations(
        options({ executionLimits: { shutdownTimeout: over, compensationTimeout: over } }),
      ),
    ).toEqual([
      { code: "limits.timeout-invalid", message: `its ${String(shutdown)}`, nodes: [NAME] },
      { code: "limits.timeout-invalid", message: `its ${String(compensation)}`, nodes: [NAME] },
    ]);
    expect(String(shutdown)).toContain("executionLimits.shutdownTimeout");
  });

  it("#1400: names the wait for the erasures and the longest pause between their tries the same way", () => {
    const limits = { erasureLookTimeout: over, maxErasureRetryPause: over };

    expect(limitViolations(options({ executionLimits: limits }))).toEqual(
      Object.keys(limits).map((field) => ({
        code: "limits.timeout-invalid",
        message: `its ${String(timerProblemOf(`executionLimits.${field}`, over, MAX_TIMEOUT))}`,
        nodes: [NAME],
      })),
    );
  });

  it("names the start timeout of an isolated worker's process above the maximum", () => {
    const entry = "file:///app/main.js";
    const start = timerProblemOf("isolatedWorker.startTimeout", over, MAX_TIMEOUT);

    expect(limitViolations(options({ isolatedWorker: { entry, startTimeout: over } }))).toEqual([
      { code: "limits.timeout-invalid", message: `its ${String(start)}`, nodes: [NAME] },
    ]);
    expect(
      limitViolations(options({ isolatedWorker: { entry, startTimeout: MAX_TIMEOUT } })),
    ).toEqual([]);
  });

  it("names a limit of takeovers that is no whole number from 1 (#1878)", () => {
    for (const value of [0, -1, 1.5, Number.NaN, Infinity]) {
      expect(limitViolations(options({ recovery: { maxTakeovers: value } }))).toEqual([
        {
          code: "limits.max-takeovers-invalid",
          message: `its recovery.maxTakeovers is ${String(value)}, not a whole number from 1 or false — @Application({ recovery: { maxTakeovers: 3 } }) holds an execution at its third takeover without progress`,
          nodes: [NAME],
        },
      ]);
    }
    for (const recovery of [{}, { maxTakeovers: 1 }, { maxTakeovers: false as const }])
      expect(limitViolations(options({ recovery }))).toEqual([]);
  });
});
