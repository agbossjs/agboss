/**
 * #899, #1399: a judge or an arbiter that runs past its timeout after its model answered. The answer's own call, which
 * the failed step carries, and the check's, which the timeout does not carry, are each counted once: in the ledger, in
 * the step's record, in the execution's and in the turn's cost.
 */
import { afterEach, describe, expect, vi } from "vitest";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { ExecutionRecordRepository } from "../../src/index.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { decideWith, replyWith, testWith } from "../../src/testing/index.js";
import { seconds, usd } from "../../src/units/index.js";
import { ScoreDto } from "../flow/fixtures/quorum-dtos.js";
import { SkillsPanelAgent } from "../flow/fixtures/quorum-runtime-parts.js";
import { execute } from "../helpers/flow.js";
import {
  ChatArbitratedStart,
  ChatJudgedAgent,
  ChatJudgedStart,
  DecisionArbitratedStart,
  DecisionJudgedAgent,
  DecisionJudgedStart,
  LateChatArbiter,
  LateChatJudge,
  LateDecisionArbiter,
  LateDecisionJudge,
  plan,
  TimeoutSpendApplication,
} from "./fixtures/timeout-spend.workflow.js";

const test = testWith(TimeoutSpendApplication);

const ANSWER = usd(1);
const CHECK = usd(2);
const written = replyWith("an answer", { cost: ANSWER });
const arbitrated = replyWith(ScoreDto, { score: 7 }, { cost: ANSWER });
const chat = replyWith("fine", { cost: CHECK });
const decision = decideWith({ fine: 1 }, { cost: CHECK });

const CHECKS = [
  ["a judge on a chat model", ChatJudgedStart, ChatJudgedAgent, written, LateChatJudge, chat],
  [
    "a judge on a decisions model",
    DecisionJudgedStart,
    DecisionJudgedAgent,
    written,
    LateDecisionJudge,
    decision,
  ],
  [
    "an arbiter on a chat model",
    ChatArbitratedStart,
    SkillsPanelAgent,
    arbitrated,
    LateChatArbiter,
    chat,
  ],
  [
    "an arbiter on a decisions model",
    DecisionArbitratedStart,
    SkillsPanelAgent,
    arbitrated,
    LateDecisionArbiter,
    decision,
  ],
] as const;

/**
 * A judge's timeout fails its agent's step; an arbiter's leaves its candidate's place empty, and the quorum is missed.
 * The second records today's behaviour, not a rule: whether a hung arbiter should fail the launch, as one that throws
 * does, is an open question.
 */
const failureOf = (start: unknown) =>
  start === ChatJudgedStart || start === DecisionJudgedStart
    ? StepError.CodeTimeout
    : StepError.QuorumNotReached;

/** What the history and the ledger kept, watched for the test. */
const kept = () => {
  const saved = vi.spyOn(InMemoryExecutionHistoryRepository.prototype, "save");
  const ledger = vi.spyOn(InMemoryCostLedgerRepository.prototype, "saveAll");
  return {
    record: () => {
      const record = saved.mock.calls.at(-1)?.[0];
      if (record === undefined) throw new Error("no history was kept");
      return record;
    },
    costs: () => ledger.mock.calls.flatMap(([, entries]) => entries.map((e) => e.costUsd)).sort(),
  };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(CHECKS)("%s, past its timeout", (_name, start, agent, answer, check, checked) => {
  test("the answer and the check that answered are each counted once", async ({
    app,
    mockModel,
    clock,
  }) => {
    const stores = kept();
    mockModel(agent).thenReturn(answer);
    mockModel(check).thenReturn(checked);
    plan.asks = 1;
    const hung = new Promise<void>((resolve) => (plan.hung = resolve));

    const failed = execute(
      app,
      start,
      start === ChatJudgedStart || start === DecisionJudgedStart ? { text: "go" } : { name: "Ann" },
    ).catch((error: unknown) => error);
    await hung;
    await clock.advance(seconds(6));

    expect(await failed).toBeInstanceOf(failureOf(start));
    expect(stores.costs()).toEqual([ANSWER, CHECK]);
    const record = stores.record();
    expect(record.spend).toMatchObject({ totalUsd: 3, calls: 2 });
    expect(record.steps.map(({ spend }) => spend.totalUsd).filter((spent) => spent > 0)).toEqual([
      3,
    ]);
    const turn = await app
      .resolve(ExecutionRecordRepository)
      .findByTenantIdAndRunId("default", record.executionId);
    expect(turn?.costUsd).toBe(3);
  });
});
