/**
 * #1462: a code judge's `judge()` runs against the cascade's timeout (its own over it); a declarative judge is a
 * model call and is not cut by it. The shard `assembly-bounds` mutates the cut.
 */
import { describe, expect, it } from "vitest";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { verdictOfJudge } from "../../src/judges/declarative-judge.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";

const hung = {
  judge: (): Promise<never> => new Promise<never>(() => undefined),
};
const model = { model: "m" } as never;
const input = { task: "t", output: "o" } as never;

describe("#1462: a code judge past its timeout", () => {
  it("fails with CodeTimeout naming the judge at the bound it was given", async () => {
    const clock = new VirtualClock();
    const judge = { name: "slow-judge", handler: hung, codeTimeout: seconds(5) } as never;
    const pending = verdictOfJudge(judge, input, model, clock);

    // the rejection is handled when the clock has moved: mark it handled meanwhile
    void pending.catch(() => undefined);

    await clock.advance(seconds(6));

    await expect(pending).rejects.toBeInstanceOf(StepError.CodeTimeout);
    await expect(pending).rejects.toMatchObject({
      codeName: "slow-judge",
      codeKind: "judge",
      timeout: seconds(5),
    });
  });

  it("gives the verdict of a judge that answers in time", async () => {
    const clock = new VirtualClock();
    const verdict = { passed: true, reason: "fine" };
    const judge = {
      name: "quick-judge",
      handler: { judge: () => verdict },
      codeTimeout: seconds(5),
    } as never;

    await expect(verdictOfJudge(judge, input, model, clock)).resolves.toEqual(verdict);
  });
});
