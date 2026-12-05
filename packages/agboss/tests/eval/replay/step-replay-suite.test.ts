/**
 * #863, decision 142: a workflow suite under `--replay-unchanged` — what `runSuiteOn` does with the step replay cache: the
 * second run of a case answers the desk agent from the cache (its tool calls and its answer as the record keeps them), the
 * trajectory checks read the replayed record, the artifact says `isReplayed` and spends nothing, and runs `1..k` are `k` samples.
 */
import { afterEach, describe, expect, it } from "vitest";
import { CheckStatus, EvalSuite, evalCase, toolCall, turn } from "../../../src/eval/index.js";
import type { ReplayEntry } from "../../../src/eval/replay/entry.js";
import type { ReplayLast } from "../../../src/eval/replay/last.js";
import { replayManifestOf } from "../../../src/eval/replay/manifest.js";
import type { EvalReplay, ReplayStore } from "../../../src/eval/replay/session.js";
import { evalRunReportOf } from "../../../src/eval/run/read-report.js";
import { runSuiteOn } from "../../../src/eval/run/run-suite.js";
import { TestEnvironment } from "../../../src/testing/environment.js";
import { callTool, replyWith } from "../../../src/testing/index.js";
import { usd } from "../../../src/units/index.js";
import {
  DeskAgent,
  DeskAnswerDto,
  DeskWorkflowStart,
  EvalDeskApplication,
  GetOrderTool,
  RefundRecordedJudge,
  RefundTool,
} from "../../flow/fixtures/eval-desk.fixture.js";

@EvalSuite({
  name: "replayed-desk-eval-suite",
  description: "One case, looked up by order",
  start: DeskWorkflowStart,
  cases: [
    evalCase({
      name: "looks-order-9-up",
      tenant: { tenantId: "eval-acme", plan: "pro" },
      execution: { userId: "eval-user-9" },
      turns: [turn({ text: "Where is order 9?" })],
      tools: { required: [toolCall(GetOrderTool, { orderId: "9" })] },
    }),
  ],
})
class ReplayedDeskEvalSuite {}

@EvalSuite({
  name: "refund-desk-eval-suite",
  description: "One refund, judged by the ledger",
  start: DeskWorkflowStart,
  judges: [RefundRecordedJudge],
  cases: [
    evalCase({
      name: "refunds-order-9",
      tenant: { tenantId: "eval-acme", plan: "pro" },
      execution: { userId: "eval-user-9" },
      turns: [turn({ text: "Refund order 9." })],
    }),
  ],
})
class RefundDeskEvalSuite {}

class MemoryStore implements ReplayStore {
  readonly files = new Map<string, unknown>();
  read(file: string): unknown {
    return this.files.get(file);
  }
  write(file: string, entry: ReplayEntry | ReplayLast): void {
    this.files.set(file, JSON.parse(JSON.stringify(entry)) as unknown);
  }
}

const NOW = new Date("2026-12-05T12:00:00.000Z");
const manifest = replayManifestOf({ core: "a".repeat(64) });

const sessionOf = (store: ReplayStore): EvalReplay => ({
  ttlMs: 3_600_000,
  now: () => NOW,
  store,
  caseIdentityOf: () => "c".repeat(64),
  manifestOfNode: () => undefined,
  manifestOfStep: () => manifest,
  manifestOfJudge: () => undefined,
  decisions: [],
});

let environment: TestEnvironment | undefined;
afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

const answer = (text: string) => replyWith(DeskAnswerDto, { text }, { cost: usd(0.02) });

async function appWith(...says: readonly string[]) {
  const env = await TestEnvironment.of(EvalDeskApplication);
  environment = env;
  const model = env.mockModel(DeskAgent);
  for (const text of says) model.thenReturn(callTool(GetOrderTool, { orderId: "9" }), answer(text));
  return { env, built: await env.newApp() };
}

/** One run of the suite's one case through `replay`: its result. */
async function runOnce(built: Awaited<ReturnType<typeof appWith>>["built"], replay: EvalReplay) {
  const report = await runSuiteOn(built, ReplayedDeskEvalSuite, {
    runs: 1,
    isolateAttempts: false,
    replay,
  });
  return { report, run: report.cases[0]?.runResults[0] };
}

describe("a workflow suite through the step replay cache", () => {
  it("replays the agent's tool calls and answer: the trajectory check passes on the record, nothing is spent", async () => {
    const { env, built } = await appWith("Order 9 shipped.");
    const store = new MemoryStore();
    const live = sessionOf(store);
    const { run: first } = await runOnce(built, live);
    expect(first?.passed).toBe(true);
    expect(first?.executionUsd).toBeGreaterThan(0);
    expect(live.decisions).toMatchObject([{ kind: "step", node: "desk-agent", outcome: "live" }]);

    const replay = sessionOf(store);
    const { run, report } = await runOnce(built, replay);

    expect(run?.passed).toBe(true);
    expect(run?.checks.map((check) => check.status)).toEqual([CheckStatus.Passed]);
    expect(Number(run?.executionUsd)).toBe(0);
    expect(env.mockModel(DeskAgent).requests).toHaveLength(2);
    expect(replay.decisions).toMatchObject([
      { kind: "step", node: "desk-agent", outcome: "replayed" },
    ]);
    expect(replay.decisions[0]?.savedUsd).toBeCloseTo(0.02, 5);
    // the artifact, as a file reads it back
    expect(() => evalRunReportOf(JSON.parse(JSON.stringify(report)))).not.toThrow();
  });

  it("the step says isReplayed in the trace, with its tool calls and no model call; the start does not", async () => {
    const { built } = await appWith("Order 9 shipped.");
    const store = new MemoryStore();
    await runOnce(built, sessionOf(store));

    const { run } = await runOnce(built, sessionOf(store));

    const agent = run?.trace?.steps.find((step) => step.component === "desk-agent");
    expect(agent?.isReplayed).toBe(true);
    expect(agent?.toolCalls.map((call) => call.tool)).toEqual(["get-order-tool"]);
    expect(agent?.modelCalls).toEqual([]);
    expect(Number(agent?.spentUsd)).toBe(0);
    const start = run?.trace?.steps.find((step) => step.component === "desk-workflow-start");
    expect(start?.isReplayed).toBeUndefined();
  });

  it("runs 1..k are k samples: the second run of a case is live although the first is recorded", async () => {
    const { built } = await appWith("first sample", "second sample");
    const store = new MemoryStore();
    const replay = sessionOf(store);

    const report = await runSuiteOn(built, ReplayedDeskEvalSuite, {
      runs: 2,
      isolateAttempts: false,
      replay,
    });

    const [one, two] = report.cases[0]?.runResults ?? [];
    expect(replay.decisions.map((decision) => [decision.run, decision.outcome])).toEqual([
      [1, "live"],
      [2, "live"],
    ]);
    expect(JSON.stringify(one?.trace?.output)).toContain("first sample");
    expect(JSON.stringify(two?.trace?.output)).toContain("second sample");
  });
});

async function runRefundOnce(
  built: Awaited<ReturnType<typeof appWith>>["built"],
  replay: EvalReplay,
) {
  const report = await runSuiteOn(built, RefundDeskEvalSuite, {
    runs: 1,
    isolateAttempts: false,
    replay,
  });
  return { run: report.cases[0]?.runResults[0] };
}

describe("a step in which a tool that is not read-only ran", () => {
  it("is never replayed: the refund is made again by the live step, and the ledger judge passes on both runs", async () => {
    const env = await TestEnvironment.of(EvalDeskApplication);
    environment = env;
    const model = env.mockModel(DeskAgent);
    for (const _run of [1, 2])
      model.thenReturn(
        callTool(RefundTool, { orderId: "9", amountCents: 100 }),
        answer("Refunded."),
      );
    const built = await env.newApp();
    const store = new MemoryStore();

    const first = await runRefundOnce(built, sessionOf(store));
    const replay = sessionOf(store);
    const second = await runRefundOnce(built, replay);

    expect(first.run?.passed).toBe(true);
    expect(second.run?.passed).toBe(true);
    expect(store.files.size).toBe(0);
    expect(replay.decisions).toMatchObject([
      { kind: "step", node: "desk-agent", outcome: "live", reason: "not-recorded" },
    ]);
    expect(env.mockModel(DeskAgent).requests).toHaveLength(4);
  });
});
