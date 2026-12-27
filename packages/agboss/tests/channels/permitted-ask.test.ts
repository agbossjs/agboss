/** #1520: the hold policy's own `ask.permitAnswer`, on the built-in task that has none: it alone decides, and fails closed. */
import { describe, expect, it, vi } from "vitest";
import { assertAnswerPermitted } from "../../src/app/answer-permit.js";
import type { HoldPolicy } from "../../src/application/hold-policy.js";
import { resolvedAskMissingInput } from "../../src/application/hold-policy-ask.js";
import { codeBoundOf, permittedAsk } from "../../src/components/permitted-ask.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import type { PauseTarget } from "../../src/flow/runtime/pause-channel.js";
import { HoldMissingInputTask, HoldReason } from "../../src/index.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { seconds } from "../../src/units/index.js";
import { VirtualClock } from "../../src/testing/clock.js";

const TARGET: PauseTarget = {
  name: "hold-missing-input-task",
  cls: HoldMissingInputTask,
  kind: "external-task",
  respondent: PauseRespondent.Delegate,
  channels: new Map(),
};
const PAUSE = { ...pauseOf("p-1"), assignees: ["ann"] };
const BOUND = { timeout: seconds(5), clock: new VirtualClock() };

const targetWith = (permitAnswer: unknown): PauseTarget => {
  const policy = { [HoldReason.RequiredInputMissing]: { ask: { permitAnswer } } } as HoldPolicy;
  return permittedAsk(TARGET, resolvedAskMissingInput(policy, undefined), BOUND);
};

const answeredBy = (permitAnswer: unknown, id: string): Promise<void> =>
  assertAnswerPermitted(
    { permits: () => targetWith(permitAnswer).permitAnswer },
    PAUSE,
    { id },
    { orderId: "o-1" },
  );

describe("ask.permitAnswer", () => {
  it("is told who answers, for whom it is and what they said; a person it lets through need not be an assignee", async () => {
    const permitAnswer = vi.fn((ctx: { readonly actor?: { readonly id: string } }) =>
      Promise.resolve(ctx.actor?.id === "lead"),
    );

    await expect(answeredBy(permitAnswer, "lead")).resolves.toBeUndefined();
    expect(permitAnswer.mock.calls[0]?.[0]).toMatchObject({
      actor: { id: "lead" },
      assignees: ["ann"],
      output: { orderId: "o-1" },
    });
    await expect(answeredBy(permitAnswer, "ann")).rejects.toThrow(PauseError.PermissionDenied);
  });

  it.each([
    [
      "a throw",
      () => {
        throw new Error("directory down");
      },
    ],
    ["a truthy value that is not true", () => "yes"],
    ["what is no function", "everybody"],
  ])("%s refuses", async (_what, permitAnswer) => {
    await expect(answeredBy(permitAnswer, "ann")).rejects.toThrow(PauseError.PermissionDenied);
  });

  it("is the built-in task's only, and nothing when the policy names none", () => {
    class Other {
      readonly mark = "o";
    }
    const other: PauseTarget = { ...TARGET, cls: Other };
    const policy = { [HoldReason.RequiredInputMissing]: { ask: { permitAnswer: () => true } } };
    const ask = resolvedAskMissingInput(policy, undefined);
    expect(permittedAsk(other, ask, BOUND)).toBe(other);
    expect(targetWith(undefined)).toBe(TARGET);
    expect(permittedAsk(TARGET, undefined, BOUND)).toBe(TARGET);
  });
});

describe("codeBoundOf", () => {
  it("carries the workflow defaults.actions.timeout and the services clock", () => {
    const clock = new VirtualClock();
    expect(
      codeBoundOf({ defaults: { actions: { timeout: seconds(7) } } } as never, { clock } as never),
    ).toStrictEqual({ timeout: seconds(7), clock });
    expect(codeBoundOf({ defaults: {} } as never, { clock } as never)).toStrictEqual({
      timeout: undefined,
      clock,
    });
  });
});
