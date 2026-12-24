/**
 * Review 0.1.4: a code arbiter that asked its own model and then ran past its timeout (`StepError.CodeTimeout`, which
 * carries no spend) hands what the call cost to the branch, once.
 */
import { expect, it, vi } from "vitest";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import type { ArbiterClass } from "../../../src/flow/ast.js";
import { LiveArbiterModel } from "../../../src/flow/runtime/launch/arbiter-live.js";
import { judgeAnswer } from "../../../src/flow/runtime/launch/arbiters.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { seconds, usd } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";

const DeskAgent = { name: "DeskAgent" };

vi.mock("../../../src/flow/decorators/arbiter.js", async (original) => ({
  ...(await original<object>()),
  arbiterOf: () => ({ options: { name: "desk-arbiter", deps: [LiveArbiterModel] } }),
  isCodeArbiter: () => true,
  hasArbiterModel: () => true,
  answerMethodsOf: () => [{ targets: [DeskAgent], method: "fromDesk" }],
}));

const paid: UsageRecord = {
  provider: "test-provider",
  ...ZERO_USAGE,
  caller: "arbiter:desk-arbiter",
  model: "m",
  costUsd: usd(0.25),
  costSource: CostSource.Api,
};

it("a code arbiter past its timeout hands the call it paid for to the branch once", async () => {
  const clock = new VirtualClock();
  const kept: UsageRecord[] = [];
  let ask: () => void = () => undefined;
  const deps = {
    instanceOf: () => ({
      fromDesk: () => {
        ask();
        return new Promise(() => undefined);
      },
    }),
    modelOf: () => ({
      metered: ({ spent }: { spent: UsageRecord[] }) => {
        ask = () => void spent.push(paid);
        return { model: "m" };
      },
    }),
    beforeModelCall: () => Promise.resolve(),
    signal: new AbortController().signal,
    codeBound: { timeout: seconds(5), clock },
    keepSpend: (usage: readonly UsageRecord[]) => void kept.push(...usage),
  };

  const pending = judgeAnswer(
    asFixture<ArbiterClass>({ name: "DeskArbiter" }),
    { node: "DeskAgent", answer: { score: 7 } },
    deps as never,
  ).catch((error: unknown) => error);
  await clock.advance(seconds(6));
  const error = await pending;

  expect(error).toBeInstanceOf(StepError.CodeTimeout);
  expect((error as StepError.CodeTimeout).usage).toEqual([]);
  expect(kept).toEqual([paid]);
});
