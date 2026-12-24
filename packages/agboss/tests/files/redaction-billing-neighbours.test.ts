/**
 * #899 (second review of #1809): what was paid beside a file — masking a tool's text result or the agent's answer, the
 * knowledge searched for the input — is billed when that file, or a guardrail after it, fails the step.
 */
import { describe, expect, it } from "vitest";
import { BudgetScope } from "../../src/budgets/budget.js";
import { BudgetMeter } from "../../src/budgets/execution-budgets.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { rememberDtoOf } from "../../src/dto/redact.js";
import { FileSource, FileView } from "../../src/files/model-files.js";
import { withFiles } from "../../src/files/tool-files.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { guardedAnswer } from "../../src/flow/runtime/runners/answer-guard.js";
import { makeInputNode } from "../../src/graph/agent-loop/input-node.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { VirtualClock } from "../../src/testing/index.js";
import { usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { FetchedDto, inline, PNG_BYTES } from "./reader.factory.js";

const spentBy = (caller: string): UsageRecord => ({
  ...ZERO_USAGE,
  caller,
  model: "m",
  provider: "test-provider",
  costUsd: usd(1),
  costSource: CostSource.Api,
});

const gone = new StepError.FileMaskingFailed({ agent: "a", reason: "no redaction" });
const file = inline(PNG_BYTES, "image/png", "a.png");

/** An agent's files, of which none can be read. */
const runtime = {
  agent: "a",
  settings: {
    sources: [FileSource.Input, FileSource.ToolResults],
    views: [FileView.Redacted],
    maxFiles: 5,
    maxFileSize: 1e6,
    maxTotalFileSize: 1e6,
    allowedMediaTypes: ["image/png"],
  },
  context: () => {
    throw gone;
  },
};

const meterOf = () =>
  new BudgetMeter(
    [{ budget: { name: "b" }, scope: BudgetScope.Execution, key: "e-1", maxSpend: 100 }],
    new InMemoryCostLedgerRepository(),
    new VirtualClock(new Date("2026-12-24T12:00:00.000Z")),
    0,
  );

/** Policies whose detector costs a dollar a search, and hide nothing. */
const paidPolicies = () =>
  new PiiPolicySet(
    [
      {
        name: "paid-pii-policy",
        key: "k",
        meta: { name: "paid-pii-policy", rules: [] },
        actions: new Map(),
        find: () => Promise.resolve({ findings: [], usage: [spentBy("pii:paid-pii-policy")] }),
        findNow: () => [],
        refusalOf: () => Promise.resolve(undefined),
      },
    ] as never,
    "field-key",
  );

const down = new Error("the check is down");
const brokenGuardrail = {
  guardrail: { name: "broken-guardrail" },
  decide: () => Promise.reject(down),
  refusal: () => Promise.resolve("no"),
};

/** What the step is told when `work` fails, and why it failed. */
async function failed(work: () => Promise<unknown>) {
  const told: string[] = [];
  const services = { reportUsage: (record: UsageRecord) => void told.push(record.caller) };
  const error = await runInFrame({ ...testFrame(), services }, work).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  return { told, error };
}

describe("the masking of a tool's text result", () => {
  /** The call's files fail with `thrown`: what the step is told, and the spend its answer carries. */
  const filesFailing = async (thrown: Error) => {
    const output = {};
    rememberDtoOf(output, FetchedDto);
    const closed = { content: "", usage: [spentBy("pii:paid")], piiTokens: {}, piiMasked: {} };
    const call = { closed, output: { kind: "ok", value: { file } } };
    const fileRuntime = {
      ...runtime,
      context: () => {
        throw thrown;
      },
    };
    const deps = { agent: { name: "a" }, budgets: meterOf(), fileRuntime };
    const tool = { name: "fetch-tool", output };
    const carried: string[] = [];
    const ended = await failed(async () => {
      const filed: { closed: typeof closed; usage: readonly UsageRecord[] } = await withFiles(
        deps as never,
        tool as never,
        {} as never,
        call as never,
      );
      carried.push(...[...filed.closed.usage, ...filed.usage].map(({ caller }) => caller));
    });
    return { ...ended, carried };
  };

  it("is billed once, with the answer that is withheld, when the tool's file fails", async () => {
    const { told, error, carried } = await filesFailing(gone);

    expect(error).toBeUndefined();
    expect(carried).toEqual(["pii:paid"]);
    expect(told).toEqual([]);
  });

  it("is billed once, to the step, when a budget stops the tool's file", async () => {
    const stop = new LimitError.Budget({
      budget: { name: "b" },
      scope: BudgetScope.Execution,
      key: "e-1",
      maxSpend: usd(1),
      spent: usd(1),
      path: [],
      spentUsd: usd(1),
    });

    const { told, error, carried } = await filesFailing(stop);

    expect(error).toBe(stop);
    expect(carried).toEqual([]);
    expect(told).toEqual(["pii:paid"]);
  });
});

describe("the knowledge searched for an input", () => {
  const inputOf = (inputFiles: readonly unknown[], guardrails: readonly unknown[]) => {
    const source = {
      name: "docs",
      topK: 3,
      retrieve: () =>
        Promise.resolve({ results: [], costUsd: usd(1), usage: [spentBy("reranker:docs")] }),
    };
    const deps = {
      agent: { name: "a", knowledge: [source] },
      budgets: meterOf(),
      fileRuntime: runtime,
      guardrails,
      pii: paidPolicies(),
    };
    const state = {
      usage: [],
      from: { usage: 0 },
      flowPath: ["a"],
      inputMessage: "hello",
      summaries: [],
      history: [],
      approvals: [],
      piiTokens: {},
      piiValues: [],
      piiKey: "k",
      inputFiles,
      fileTally: { count: 0, bytes: 0 },
      fileTranscripts: {},
    };
    return () => makeInputNode(deps as never)(state as never);
  };

  it("and its reranker are billed once when an input file fails", async () => {
    const source = { descriptor: file, field: "document", producer: "p" };

    const { told, error } = await failed(inputOf([source], []));

    expect(error).toBe(gone);
    expect(told).toEqual(["rag:docs", "reranker:docs"]);
  });

  it("and the masking of the input are billed once when a guardrail cannot decide", async () => {
    const { told, error } = await failed(inputOf([], [brokenGuardrail]));

    expect(error).toBe(down);
    expect(told.sort()).toEqual(["pii:paid-pii-policy", "rag:docs", "reranker:docs"]);
  });
});

describe("the masking of an agent's answer", () => {
  const answered = (answerFiles: readonly unknown[]) => () =>
    guardedAnswer(
      "a",
      { reply: "the answer", answerFiles, fileTranscripts: {}, usage: [] } as never,
      { loop: { values: [], key: "k" }, tokens: {} } as never,
      {
        guardrails: { outputOf: () => [brokenGuardrail] },
        pii: { policiesOf: () => paidPolicies() },
      } as never,
      { reading: { runtime, budgets: meterOf() }, state: { usage: [], path: [] } } as never,
    );

  it("is billed once when a file of the answer fails", async () => {
    const { told, error } = await failed(answered([file]));

    expect(error).toBe(gone);
    expect(told).toEqual(["pii:paid-pii-policy"]);
  });

  it("is billed once when a guardrail cannot decide", async () => {
    const { told, error } = await failed(answered([]));

    expect(error).toBe(down);
    expect(told).toEqual(["pii:paid-pii-policy"]);
  });
});
