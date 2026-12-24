/**
 * Review 0.1.4 H2: what reading a free-text reply was billed is counted in the tree's budgets whatever becomes of the
 * reading — in the frame an application makes for a pause, whose step is not running and so has no report of its own.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pauseFrameOf, type PauseTree } from "../../src/app/pause-frame.js";
import { replyAnsweringOf } from "../../src/app/reply-answer.js";
import { meterOf } from "../../src/budgets/execution-budgets.js";
import { readByDecision } from "../../src/channels/reply-decision.js";
import { readByModel, type ReplyCall, type ReplyReading } from "../../src/channels/reply-reader.js";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import { ToolCallApprovalDecisionDto } from "../../src/dto/standard/framework.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { DEFAULT_TENANT } from "../../src/flow/context/context-values.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { AIMessage } from "../../src/langchain-adapter/messages.js";
import { createProviderGateway } from "../../src/llm/gateway.js";
import { DecisionsDriver, ModelCost, ModelProvider } from "../../src/models/index.js";
import { ModelProviderDirectory } from "../../src/models/resolve.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { seconds, usd } from "../../src/units/index.js";
import { instanceCalls } from "../models/gateway.js";

vi.mock("../../src/budgets/execution-budgets.js", async (original) => ({
  ...(await original<typeof import("../../src/budgets/execution-budgets.js")>()),
  meterOf: vi.fn(),
}));
vi.mock("../../src/app/own-deps.js", () => ({ ownDepsOf: (deps: unknown) => deps }));
vi.mock("../../src/flow/runtime/workflow-keys.js", () => ({
  workflowIdentityOf: () => ({ name: "w", version: "1", type: Object, configHash: "h" }),
  nodeRecordIn: () => ({ name: "n", kind: "agent" }),
}));

const PRICE = { inputPerMillion: usd(1), outputPerMillion: usd(2) };
const deciding = {
  timeout: seconds(5),
  cost: ModelCost.fromPrices({ "first/decide": PRICE, "backup/decide": PRICE }),
};

@ModelProvider({
  ...deciding,
  name: "reply-backup",
  driver: DecisionsDriver({ baseUrl: "http://backup.test/v1" }),
  model: "backup/decide",
})
class Backup {}

@ModelProvider({
  ...deciding,
  name: "reply-first",
  driver: DecisionsDriver({ baseUrl: "http://first.test/v1" }),
  model: "first/decide",
  fallback: { provider: Backup },
})
class First {}

const tree: PauseTree = {
  contexts: { tenant: DEFAULT_TENANT, execution: {} },
  ownerId: undefined,
  startedVersion: "1",
};
const pause = pauseOf("p-1");
const pii = { policies: new PiiPolicySet([], ""), known: {} };
const interpreter = {
  channel: "c",
  interpreter: Object,
  name: "reader",
  answer: ToolCallApprovalDecisionDto,
  model: "first/decide",
  instructions: "Read.",
} as never;
const input = { ask: { tool: "wire" }, reply: "yes" };

/** What the tree's meter was told, in one list. */
const counted: UsageRecord[] = [];

/** The answering of a reply read by `read`, in the frame an application makes for the pause. */
const answeringBy = (read: () => Promise<ReplyReading>) =>
  replyAnsweringOf(
    {
      workflow: "w",
      budgets: { name: "application" } as never,
      treeStateOf: () => Promise.resolve({ budgets: [] } as never),
      frameOf: () =>
        Promise.resolve(
          pauseFrameOf({ graph: { nodes: new Map(), type: Object } } as never, pause, tree),
        ),
      piiOf: () => pii,
    },
    (call: ReplyCall) => runInFrame(call.frame, read),
  );

/** A decision model's reading, its two providers answering with `first` and `backup`. */
const byDecision = (first: () => Response, backup: () => Response) => async () => {
  const gateway = createProviderGateway(ModelProviderDirectory.of([First]), {
    env: {},
    calls: instanceCalls(),
    send: (url) =>
      Promise.resolve((url as string).startsWith("http://first.test/") ? first() : backup()),
  });
  const site = {
    gateway,
    model: "first/decide",
    modelProvider: "reply-first",
    caller: "channel-interpreter:reader",
    pii,
  };
  const reading = await readByDecision(interpreter, input, site);
  if (reading.kind === "declined") throw new Error(reading.reason);
  return { kind: "read" as const, decision: reading.answer, usage: reading.usage };
};

const usage = { input_tokens: 700, output_tokens: 40 };
const approved = () =>
  Response.json({ answers: { approved: { type: "boolean", probability: 0.9 } }, usage });
const broken = () =>
  new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("socket hang up"));
      },
    }),
  );

beforeEach(() => {
  counted.length = 0;
  const record = (given: readonly UsageRecord[]) => {
    counted.push(...given);
    return Promise.resolve();
  };
  vi.mocked(meterOf).mockReturnValue({ record } as never);
});

describe("review 0.1.4 H2: a reply's reading in the frame of a pause", () => {
  it("a chat answer that was billed and cannot be priced is counted, and the reading fails", async () => {
    const answer = new AIMessage({
      content: "ok",
      usage_metadata: { input_tokens: 700, output_tokens: 40, total_tokens: 740 },
    });
    const gateway = {
      chatModel: () => ({ bindTools: () => ({ invoke: () => Promise.resolve(answer) }) }),
    } as never;
    const answering = answeringBy(async () => {
      const settings = { model: "m", maxTokens: 10 };
      await readByModel(interpreter, input, { gateway, settings, callbacks: [], pii });
      throw new Error("the answer has no price, so it is not read");
    });

    await expect(answering(pause, "yes", undefined, (decision) => decision)).rejects.toThrow(
      "no price",
    );

    expect(counted.map((record) => record.inputTokens)).toEqual([700]);
  });

  it("a decision that answers no question is counted, under the original failure", async () => {
    const answering = answeringBy(byDecision(() => Response.json({ usage }), approved));

    const failure: unknown = await answering(pause, "yes", undefined, (decision) => decision).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(DecisionError.InvalidResponse);
    expect(counted.map((record) => [record.provider, record.inputTokens])).toEqual([
      ["reply-first", 700],
    ]);
  });

  it("a provider billed before a fallback answered is counted, and part of the answer's spend", async () => {
    const answering = answeringBy(byDecision(broken, approved));

    const read = await answering(pause, "yes", undefined, (decision) => decision);

    expect(read.decision).toEqual({ approved: true });
    expect(counted.map((record) => record.provider)).toEqual(["reply-first", "reply-backup"]);
    expect(read.usage).toEqual(counted);
  });
});
