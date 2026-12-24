/**
 * #899 (review of #1809): the readers that find the redacted copy in the execution's cache — the judges, the output
 * guardrails, the messages of a tool's files — and what they do when it is not there: the real redactor and the real
 * budgets, each call checked with the ones before it and billed once, on success and on failure.
 */
import { AIMessage } from "../../src/langchain-adapter/messages.js";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { BudgetScope } from "../../src/budgets/budget.js";
import { BudgetMeter } from "../../src/budgets/execution-budgets.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { fileMaskOf } from "../../src/files/file-mask.js";
import { DEFAULT_FILE_LIMITS } from "../../src/files/file-policy.js";
import { FileRedactor, ModelImageRedactor } from "../../src/files/file-redactor.js";
import { fileRuntimeOf } from "../../src/files/file-runtime.js";
import { resolvedFilesOf } from "../../src/files/file-settings.js";
import { FileView, ModelFiles } from "../../src/files/model-files.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { answerFilesViewed } from "../../src/flow/runtime/runners/answer-guard.js";
import { makeCollectNode } from "../../src/graph/agent-loop/collect-node.js";
import { judgedFilesOf } from "../../src/graph/agent-loop/judge-files.js";
import {
  InMemoryCostLedgerRepository,
  type LedgerEntry,
} from "../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { PiiKind } from "../../src/pii/kinds.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { VirtualClock } from "../../src/testing/index.js";
import { kilobytes, seconds, usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { inline } from "./reader.factory.js";

const AGENT = "reader-agent";
const REGION = '{"regions":[{"target":"card-number","x":0.1,"y":0.1,"w":0.2,"h":0.2}]}';
const NONE = '{"regions":[]}';

const set = new PiiPolicySet(
  [
    runtimePolicyOf({
      meta: {
        name: "cards-pii-policy",
        description: "hides cards",
        rules: [PiiKind.CardNumber.mask()],
        deps: [],
      },
      instance: {},
      key: "k",
    }),
  ],
  "field-key",
);

class SeenLedger extends InMemoryCostLedgerRepository {
  readonly entries: LedgerEntry[] = [];
  override saveAll(...args: Parameters<InMemoryCostLedgerRepository["saveAll"]>): Promise<void> {
    this.entries.push(...args[1]);
    return super.saveAll(...args);
  }
}

/** A reader's parts: the redactor's model answers as told, a dollar a call; the budget holds `maxSpend` dollars. */
function partsOf(maxSpend: number, answers: string[]) {
  let made = 0;
  const model = new FakeListChatModel({ responses: answers });
  const answered = model.invoke.bind(model);
  const usage = { input_tokens: 1_000_000, output_tokens: 0, total_tokens: 1_000_000 };
  model.invoke = (async (...args: Parameters<typeof answered>) => {
    made += 1;
    return new AIMessage({ content: (await answered(...args)).content, usage_metadata: usage });
  }) as typeof model.invoke;
  const settings = {
    model: "test/redactor",
    timeout: seconds(1),
    price: { inputPerMillion: usd(1), outputPerMillion: usd(1) },
  };
  const store = new InMemoryFileRepository(new InMemoryDatabase());
  const redactor = new ModelImageRedactor();
  const runtime = fileRuntimeOf(
    {
      container: { get: (token: unknown) => (token === FileRedactor ? redactor : store) },
      registry: { fileRedactors: new Map([[AGENT, { model, settings }]]) },
    } as never,
    {
      name: AGENT,
      maxResultSize: kilobytes(8),
      files: resolvedFilesOf({
        agent: ModelFiles.of({ views: [FileView.Redacted], verifyRedaction: true }).options,
        defaults: undefined,
        limits: DEFAULT_FILE_LIMITS,
        hasPiiPolicy: true,
      }),
    } as never,
  );
  if (runtime === undefined) throw new Error("no runtime");
  const ledger = new SeenLedger();
  const budgets = new BudgetMeter(
    [{ budget: { name: "b" }, scope: BudgetScope.Execution, key: "e-1", maxSpend }],
    ledger,
    new VirtualClock(new Date("2026-12-23T12:00:00.000Z")),
    0,
  );
  return { runtime, budgets, ledger, made: () => made };
}

type Parts = ReturnType<typeof partsOf>;
type Descriptor = ReturnType<typeof inline>;

const loopState = (rest: object) => ({
  usage: [],
  from: { usage: 0 },
  flowPath: ["flow"],
  fileTranscripts: {},
  piiTokens: {},
  piiValues: [],
  piiKey: "k",
  ...rest,
});
const depsOf = ({ runtime, budgets }: Parts) => ({
  agent: { name: AGENT },
  fileRuntime: runtime,
  budgets,
  pii: set,
});
const sourceOf = (descriptor: Descriptor) => ({ descriptor, field: "f", producer: "p" });

const TOOL_FILES = "the messages of a tool's files";

/** Each reader over one file that no cache holds; the spend its result carries. */
const READERS: readonly [
  string,
  (parts: Parts, file: Descriptor) => Promise<readonly UsageRecord[]>,
][] = [
  [
    "a judge",
    async (parts, file) => {
      const state = loopState({ seen: [{ source: sourceOf(file), digest: file.sha256 }] });
      return (await judgedFilesOf(state as never, depsOf(parts) as never)).usage;
    },
  ],
  [
    "the output guardrails",
    async ({ runtime, budgets }, file) => {
      const context = {
        reading: { runtime, budgets },
        state: { usage: [], path: ["flow"] } as never,
        mask: fileMaskOf(set, {}),
      };
      const result = { answerFiles: [file], fileTranscripts: {}, usage: [] };
      return (await answerFilesViewed(AGENT, result, context)).usage;
    },
  ],
  [
    TOOL_FILES,
    async (parts, file) => {
      const call = { callId: "c1", name: "scan", args: {} };
      const files = { sources: [sourceOf(file)], digests: [file.sha256], count: 1, bytes: 1 };
      const state = loopState({
        move: new AIMessage({
          content: "",
          tool_calls: [{ id: call.callId, name: call.name, args: {}, type: "tool_call" }],
        }),
        results: { c1: { content: "the scan", files } },
        decisions: {},
        prepared: {},
        callRecords: {},
        approvals: [],
        history: [],
        reminderToken: "",
        fileTally: { count: 0, bytes: 0 },
      });
      const update = await makeCollectNode(depsOf(parts) as never)(state as never);
      return update.usage as readonly UsageRecord[];
    },
  ],
];

async function readWith(
  read: (typeof READERS)[number][1],
  maxSpend: number,
  answers: string[],
): Promise<{
  parts: Parts;
  carried: readonly UsageRecord[];
  reported: UsageRecord[];
  error: unknown;
}> {
  const parts = partsOf(maxSpend, answers);
  const bytes = await sharp({
    create: { width: 200, height: 100, channels: 3, background: "#ffffff" },
  })
    .png()
    .toBuffer();
  const reported: UsageRecord[] = [];
  const services = { reportUsage: (record: UsageRecord) => void reported.push(record) };
  let carried: readonly UsageRecord[] = [];
  let error: unknown;
  await runInFrame({ ...testFrame(), services }, async () => {
    try {
      carried = await read(parts, inline(bytes, "image/png", "card.png"));
    } catch (thrown) {
      error = thrown;
    }
  });
  await parts.budgets.record([...carried, ...reported]);
  return { parts, carried, reported, error };
}

describe.each(READERS)("%s, the copy not in the cache", (name, read) => {
  it("a clean copy: 2 made, 2 billed, carried by the result alone", async () => {
    const { parts, carried, reported, error } = await readWith(read, 100, [REGION, NONE]);

    expect(error).toBeUndefined();
    expect(parts.made()).toBe(2);
    expect(carried).toHaveLength(2);
    expect(reported).toEqual([]);
    expect(parts.ledger.entries).toHaveLength(2);
  });

  it("a second look that finds a fragment: 2 made, 2 billed once, by the step or by its result", async () => {
    const { parts, carried, reported, error } = await readWith(read, 100, [REGION, REGION]);

    const callers = ["files:redactor", "files:redactor"];
    expect(parts.made()).toBe(2);
    if (name === TOOL_FILES) {
      // the tool has run: its files are not shown, the step goes on and its result carries the spend (#1763)
      expect(error).toBeUndefined();
      expect(carried.map((record) => record.caller)).toEqual(callers);
      expect(reported).toEqual([]);
    } else {
      expect(error).toBeInstanceOf(StepError.FileMaskingFailed);
      expect(reported.map((record) => record.caller)).toEqual(callers);
    }
    expect(parts.ledger.entries).toHaveLength(2);
  });

  it("a budget the first call crossed refuses the second: 1 made, 1 billed", async () => {
    const { parts, reported, error } = await readWith(read, 0.5, [REGION, NONE]);

    expect(error).toBeInstanceOf(LimitError.Budget);
    expect(parts.made()).toBe(1);
    expect(reported).toHaveLength(1);
    expect(parts.ledger.entries).toHaveLength(1);
  });
});
