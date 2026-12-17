/**
 * #1610 AC2 (the spec owner's answer): a project's `@PiiPolicy` detector that never answers holds
 * neither a step's entry nor `app.close({ timeout })` — the entry is `MASK_FAILED` and the stop ends
 * within its timeout.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { buildApplication } from "../../src/application/create-app.js";
import { Injectable, PiiAction, PiiPolicy, StepLogger } from "../../src/index.js";
import type { PiiMatch, PiiPolicyHandler } from "../../src/index.js";
import { policyViolations } from "../../src/pii/policy-checks.js";
import { MASK_FAILED } from "../../src/logging/log-pipeline.js";
import { ms } from "../../src/units/index.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { loggingApplication, script, StuckPolicy } from "./logging.fixture.js";

beforeEach(() => {
  resetLogged();
  script.run = () => undefined;
});

describe("AC2: a stuck detector cannot hang the stop", () => {
  it("AC2: app.close({ timeout }) ends within its timeout and the entry is MASK_FAILED", async () => {
    @Injectable({ deps: [StepLogger] })
    class Stopping {
      constructor(private readonly log: StepLogger) {}
      onStop(): void {
        this.log.info("stop.entry", "raw 4111 1111 1111 1111", { card: "4111 1111 1111 1111" });
      }
    }
    const { app } = await buildApplication(
      await applicationOf(
        loggingApplication({
          providers: [RecordingLogger, Stopping],
          childPolicies: [StuckPolicy],
        }),
      ),
      {},
    );
    const startedAt = performance.now();

    await app.close({ timeout: ms(300) });

    expect(performance.now() - startedAt).toBeLessThan(4000);
    const entry = logged.find((one) => one.code === "stop.entry");
    expect(entry?.message).toBe(MASK_FAILED);
    expect(JSON.stringify(entry)).not.toContain("4111");
  });
});

describe("AC2: @PiiPolicy({ timeout })", () => {
  const codesOf = (timeout: unknown): string[] => {
    @PiiPolicy({ name: "slow-pii-policy", action: PiiAction.mask(), timeout: timeout as never })
    class Slow implements PiiPolicyHandler {
      findMatches(): readonly PiiMatch[] {
        return [];
      }
    }
    return policyViolations([Slow]).map((violation) => violation.code);
  };

  it("AC2: a positive duration up to a day passes", () => {
    expect(codesOf(ms(1))).toEqual([]);
    expect(codesOf(ms(86_400_000))).toEqual([]);
  });

  it("AC2: zero, negative, NaN, text and past a day are [pii.timeout-invalid]", () => {
    for (const bad of [0, -1, Number.NaN, "5s", 86_400_001])
      expect(codesOf(bad)).toEqual(["pii.timeout-invalid"]);
  });
});
