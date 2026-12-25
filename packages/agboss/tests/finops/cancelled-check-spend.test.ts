/**
 * #1872: an execution cancelled while a judge or an arbiter works, after its model answered. The checked answer's call
 * and the check's own are each counted once: in the ledger, so budgets see them, in the history, in the turn's cost
 * and in the caller's output.
 */
import { afterEach, describe, expect, vi } from "vitest";
import { ExecutionStatus } from "../../src/index.js";
import { decideWith, replyWith, testWith } from "../../src/testing/index.js";
import { seconds, usd } from "../../src/units/index.js";
import { ScoreDto } from "../flow/fixtures/quorum-dtos.js";
import { SkillsPanelAgent } from "../flow/fixtures/quorum-runtime-parts.js";
import { execute } from "../helpers/flow.js";
import { everywhere, keptTotals } from "./fixtures/kept-totals.js";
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
const THREAD = "t-1872-checks";
const ANSWER = usd(1);
const CHECK = usd(2);

const written = replyWith("an answer", { cost: ANSWER });
const scored = replyWith(ScoreDto, { score: 7 }, { cost: ANSWER });
const chat = replyWith("fine", { cost: CHECK });
const decision = decideWith({ fine: 1 }, { cost: CHECK });
const question = { text: "go" };
const candidate = { name: "Ann" };

const CHECKS = [
  ["a chat judge", ChatJudgedStart, question, ChatJudgedAgent, written, LateChatJudge, chat],
  [
    ...(["a decisions judge", DecisionJudgedStart, question, DecisionJudgedAgent] as const),
    ...([written, LateDecisionJudge, decision] as const),
  ],
  [
    ...(["a chat arbiter", ChatArbitratedStart, candidate, SkillsPanelAgent] as const),
    ...([scored, LateChatArbiter, chat] as const),
  ],
  [
    ...(["a decisions arbiter", DecisionArbitratedStart, candidate, SkillsPanelAgent] as const),
    ...([scored, LateDecisionArbiter, decision] as const),
  ],
] as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(CHECKS)("#1872: %s at work", (_name, start, input, agent, answer, check, checked) => {
  for (const isByCaller of [true, false])
    test(`cancelled by ${isByCaller ? "the caller's signal" : "app.cancel"}: both calls are counted once everywhere`, async ({
      app,
      mockModel,
      clock,
    }) => {
      const totals = keptTotals(THREAD);
      mockModel(agent).thenReturn(answer);
      mockModel(check).thenReturn(checked);
      plan.asks = 1;
      const hung = new Promise<void>((resolve) => (plan.hung = resolve));
      const stop = new AbortController();
      const run = execute(app, start, input, { threadId: THREAD, signal: stop.signal });
      await hung;

      if (isByCaller) stop.abort();
      else await app.cancel(THREAD);
      await clock.advance(seconds(6)); // the abandoned check ends at its 5 s boundedCode timeout, and adds nothing
      const output = await run;

      expect(output.status).toBe(ExecutionStatus.Cancelled);
      expect(await totals(app)).toEqual(everywhere(ANSWER + CHECK));
      expect(output.spend.totalUsd).toBe(ANSWER + CHECK);
    });
});
