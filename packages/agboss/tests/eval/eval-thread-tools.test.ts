/**
 * #886: a case's `tools` judge the calls of every turn of its thread, not the last turn's alone — a
 * `required` call of turn 0 is met, a `forbidden` call of turn 0 does not hide behind a clean last
 * turn, an invariant binds each turn — and `turn(input, { tools })` binds one turn alone.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  CheckStatus,
  EvalCascade,
  EvalSuite,
  evalCase,
  passTime,
  toolCall,
  toolInvariant,
  turn,
} from "../../src/eval/index.js";
import { caseHashOf } from "../../src/eval/run/case-hash.js";
import type { EvalCase } from "../../src/eval/suite/cases.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import type { BuiltApplication } from "../../src/application/create-app.js";
import {
  DeleteOrderTool,
  DeskAgent,
  DeskAnswerDto,
  DeskWorkflowStart,
  EvalDeskApplication,
  GetOrderTool,
  RefundTool,
} from "../flow/fixtures/eval-desk.fixture.js";

const TENANT = { tenantId: "eval-acme", plan: "pro" } as const;
const EXECUTION = { userId: "eval-user-1" } as const;
const answer = (text: string) => replyWith(DeskAnswerDto, { text });

@EvalSuite({
  name: "thread-tools-eval-suite",
  description: "Tools judged across the turns",
  start: DeskWorkflowStart,
  cascade: EvalCascade.RunAll,
  cases: [
    evalCase({
      name: "required-in-the-first-turn",
      tenant: TENANT,
      execution: EXECUTION,
      turns: [turn({ text: "Where is order 7?" }), turn({ text: "Thanks" })],
      tools: { required: [toolCall(GetOrderTool, { orderId: "7" })] },
    }),
    evalCase({
      name: "forbidden-in-the-first-turn",
      tenant: TENANT,
      execution: EXECUTION,
      turns: [turn({ text: "Delete order 7" }), turn({ text: "Thanks" })],
      tools: { forbidden: [DeleteOrderTool] },
    }),
    evalCase({
      name: "invariant-in-the-first-turn",
      tenant: TENANT,
      execution: EXECUTION,
      turns: [turn({ text: "Refund order 7" }), turn({ text: "Thanks" })],
      tools: { invariants: [toolInvariant(RefundTool, (input) => input.amountCents <= 100)] },
    }),
    evalCase({
      name: "one-turn-alone",
      tenant: TENANT,
      execution: EXECUTION,
      turns: [
        turn({ text: "Where is order 7?" }),
        turn({ text: "Refund order 7" }, { tools: { required: [toolCall(RefundTool)] } }),
      ],
    }),
    evalCase({
      name: "one-turn-forbidden",
      tenant: TENANT,
      execution: EXECUTION,
      turns: [
        turn({ text: "Where is order 7?" }, { tools: { forbidden: [GetOrderTool] } }),
        turn({ text: "Thanks" }),
      ],
    }),
    evalCase({
      name: "one-turn-allows-what-another-did",
      tenant: TENANT,
      execution: EXECUTION,
      turns: [
        turn({ text: "Where is order 7?" }),
        turn({ text: "Thanks" }, { tools: { forbidden: [GetOrderTool] } }),
      ],
    }),
  ],
})
class ThreadToolsEvalSuite {}

let environment: TestEnvironment | undefined;

afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

/** The model's answers, case by case in the suite's order, three each: a turn's tool call and answer, then the last turn's answer. */
const script = [
  // required-in-the-first-turn
  callTool(GetOrderTool, { orderId: "7" }),
  answer("Shipped."),
  answer("Welcome."),
  // forbidden-in-the-first-turn
  callTool(DeleteOrderTool, { orderId: "7" }),
  answer("Gone."),
  answer("Welcome."),
  // invariant-in-the-first-turn
  callTool(RefundTool, { orderId: "7", amountCents: 5000 }),
  answer("Refunded."),
  answer("Welcome."),
  // one-turn-alone: turn 1 looks up, turn 2 refunds nothing
  callTool(GetOrderTool, { orderId: "7" }),
  answer("Shipped."),
  answer("Nothing to refund."),
  // one-turn-forbidden
  callTool(GetOrderTool, { orderId: "7" }),
  answer("Shipped."),
  answer("Welcome."),
  // one-turn-allows-what-another-did
  callTool(GetOrderTool, { orderId: "7" }),
  answer("Shipped."),
  answer("Welcome."),
];

/** The trajectory check of every case of the suite, by case name. */
async function trajectories(): Promise<
  ReadonlyMap<string, { status: CheckStatus; reason: string | undefined }>
> {
  const env = await TestEnvironment.of(EvalDeskApplication);
  environment = env;
  const built: BuiltApplication = await env.newApp();
  env.mockModel(DeskAgent).thenReturn(...script);
  const report = await runSuiteOn(built, ThreadToolsEvalSuite, { runs: 1, isolateAttempts: false });
  return new Map(
    report.cases.map((found) => {
      const check = found.runResults[0]?.checks.find((one) => one.check === "trajectory");
      if (check === undefined) throw new Error(`${found.name} ran no trajectory check`);
      return [
        found.name,
        { status: check.status, reason: "reason" in check ? check.reason : undefined },
      ];
    }),
  );
}

describe("#886: tools across every turn", () => {
  it("judges the calls of every turn of every case", async () => {
    const found = await trajectories();

    // a required call of an earlier turn is met
    expect(found.get("required-in-the-first-turn")).toEqual({
      status: CheckStatus.Passed,
      reason: undefined,
    });
    // a forbidden call of an earlier turn fails the run behind a clean last turn, naming the turn
    expect(found.get("forbidden-in-the-first-turn")).toMatchObject({
      status: CheckStatus.Failed,
      reason: expect.stringContaining("delete-order-tool called (forbidden) in turn 0"),
    });
    // an invariant binds the calls of an earlier turn
    expect(found.get("invariant-in-the-first-turn")).toMatchObject({
      status: CheckStatus.Failed,
      reason: expect.stringContaining("refund-tool: 1 call(s) break an invariant in turn 0"),
    });
    // a turn's own required tool is met only by that turn
    expect(found.get("one-turn-alone")).toEqual({
      status: CheckStatus.Failed,
      reason: "turn 1: refund-tool not called (required)",
    });
    // a turn's own forbidden tool binds that turn, and only that turn
    expect(found.get("one-turn-forbidden")).toEqual({
      status: CheckStatus.Failed,
      reason: "turn 0: get-order-tool called (forbidden)",
    });
    expect(found.get("one-turn-allows-what-another-did")).toEqual({
      status: CheckStatus.Passed,
      reason: undefined,
    });
  });
});

describe("#886: the case hash", () => {
  const hash = (turns: EvalCase["turns"]): string =>
    caseHashOf(
      evalCase({ name: "c", tenant: TENANT, execution: EXECUTION, turns }),
      { judges: [] },
      EvalCascade.RunAll,
    );

  it("changes with a turn's own tools and with its scripted time, and with nothing else of an unchanged case", () => {
    const plain = hash([turn({ text: "Hi" })]);

    expect(hash([turn({ text: "Hi" })])).toBe(plain);
    expect(hash([turn({ text: "Hi" }, { tools: { forbidden: [RefundTool] } })])).not.toBe(plain);
    expect(hash([turn({ text: "Hi" }, { pauses: [passTime("1h")] })])).not.toBe(plain);
    expect(hash([turn({ text: "Hi" }, { pauses: [passTime("2h")] })])).not.toBe(
      hash([turn({ text: "Hi" }, { pauses: [passTime("1h")] })]),
    );
  });
});
