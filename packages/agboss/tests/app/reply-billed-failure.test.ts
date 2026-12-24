/**
 * Review 0.1.4 H2: what reading a free-text reply was billed is counted in the tree's budgets whatever becomes of the
 * reading — in the frame an application makes for a pause, whose step is not running and so has no report of its own.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pauseFrameOf, type PauseTree } from "../../src/app/pause-frame.js";
import { replyAnsweringOf } from "../../src/app/reply-answer.js";
import { BudgetScope } from "../../src/budgets/budget.js";
import {
  counterOf,
  meterOf,
  type ExecutionBudgetRecord,
} from "../../src/budgets/execution-budgets.js";
import type { AssembledReplyInterpreter } from "../../src/channels/discovery.js";
import { replyReaderOf } from "../../src/channels/reply-reading.js";
import { LiveDecisionModel } from "../../src/components/decision-model.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { DecisionError } from "../../src/core/error-families/decision-errors.js";
import { ToolCallApprovalDecisionDto } from "../../src/dto/standard/framework.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { DEFAULT_TENANT } from "../../src/flow/context/context-values.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { AIMessage } from "../../src/langchain-adapter/messages.js";
import { createProviderGateway, type ModelGateway } from "../../src/llm/gateway.js";
import { DecisionsDriver, ModelCost, ModelProvider } from "../../src/models/index.js";
import { ModelProviderDirectory } from "../../src/models/resolve.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds, usd } from "../../src/units/index.js";
import { instanceCalls } from "../models/gateway.js";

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

const clock = new VirtualClock();
const budget: ExecutionBudgetRecord = {
  budget: { name: "execution-budget" },
  scope: BudgetScope.Execution,
  key: "execution-1",
  maxSpend: 100,
};

/** The budgets' ledger, and every entry it was given to add: an entry written twice is in the list twice. */
let ledger = new InMemoryCostLedgerRepository();
const counted: UsageRecord[] = [];
const spentInLedger = async (): Promise<number> =>
  (await ledger.findUsageByCounter(counterOf(budget, clock.now()))).spent;
const costOf = (records: readonly UsageRecord[]): number =>
  records.reduce((sum, record) => sum + record.costUsd, 0);

/** The application's own answering of a reply: the reader of its tree, in the frame it makes for the pause. */
function answerOf(
  interpreter: Pick<AssembledReplyInterpreter, "model" | "modelProvider">,
  gateway: ModelGateway,
  instance?: unknown,
) {
  const reader = replyReaderOf({
    interpreters: [
      {
        target: pause.target,
        interpreter: Object,
        name: "reader",
        answer: ToolCallApprovalDecisionDto,
        input: undefined,
        instructions: "Read.",
        ...interpreter,
      },
    ],
    gateway,
    chatDefaults: { maxTokens: 10 },
    chatModelSettings: (model) => ({ model }),
    instanceOf: () => instance,
  });
  const answering = replyAnsweringOf(
    {
      workflow: "w",
      budgets: { ledger, clock } as never,
      treeStateOf: () => Promise.resolve({ budgets: [budget] } as never),
      frameOf: () =>
        Promise.resolve(
          pauseFrameOf({ graph: { nodes: new Map(), type: Object } } as never, pause, tree),
        ),
      piiOf: () => pii,
    },
    reader,
  );
  return answering(pause, "yes", undefined, (decision) => decision);
}

/** The answering by a decision model whose two providers answer with `first` and `backup`. */
const byDecision = (first: () => Response, backup: () => Response) =>
  answerOf(
    { model: "first/decide", modelProvider: "reply-first" },
    createProviderGateway(ModelProviderDirectory.of([First]), {
      env: {},
      calls: instanceCalls(),
      send: (url) =>
        Promise.resolve((url as string).startsWith("http://first.test/") ? first() : backup()),
    }),
  );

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
  ledger = new InMemoryCostLedgerRepository();
  const save = ledger.saveAll.bind(ledger);
  vi.spyOn(ledger, "saveAll").mockImplementation((counters, entries) => {
    counted.push(...entries);
    return save(counters, entries);
  });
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
    await expect(answerOf({ model: "m" }, gateway)).rejects.toThrow("no price");

    expect(counted.map((record) => record.inputTokens)).toEqual([700]);
  });

  it("a decision that answers no question is counted, under the original failure", async () => {
    const failure: unknown = await byDecision(() => Response.json({ usage }), approved).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(DecisionError.InvalidResponse);
    expect(counted.map((record) => [record.provider, record.inputTokens])).toEqual([
      ["reply-first", 700],
    ]);
    expect(await spentInLedger()).toBeCloseTo(costOf(counted), 12);
  });

  it("a provider billed before a fallback answered is counted, and part of the answer's spend", async () => {
    const read = await byDecision(broken, approved);

    expect(read.decision).toEqual({ approved: true });
    expect(counted.map((record) => record.provider)).toEqual(["reply-first", "reply-backup"]);
    expect(read.usage.map((record) => record.provider)).toEqual(["reply-first", "reply-backup"]);
    expect(costOf(counted)).toBeGreaterThan(0);
    expect(await spentInLedger()).toBeCloseTo(costOf(read.usage), 12);

    // the step that takes the answer meets its spend again, the reported and the returned (#727, #1847)
    const later = meterOf({ ledger, clock }, [budget], 0);
    later.tally(read.usage);
    await later.settled();
    expect(counted).toHaveLength(2);
    expect(await spentInLedger()).toBeCloseTo(costOf(read.usage), 12);
  });

  it("code that reads a reply has no paid calls: a decision it asks is refused before any request", async () => {
    const service = vi.fn(() => Promise.reject(new Error("never asked")));
    const decisions = new LiveDecisionModel("reader", service);
    const instance = {
      interpret: () =>
        decisions.decide({
          state: "yes",
          questions: { q: { type: "boolean", instructions: "Is it?" } },
        }),
    };

    const failure: unknown = await answerOf({ model: undefined }, {} as never, instance).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(PauseError.UninterpretableReply);
    expect((failure as Error).cause).toMatchObject({ code: "spend.outside-step" });
    expect(service).not.toHaveBeenCalled();
    expect(counted).toEqual([]);
  });
});
