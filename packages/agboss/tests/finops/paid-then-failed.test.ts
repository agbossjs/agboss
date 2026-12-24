/**
 * Review 0.1.4 L4 and the sweep after it: a call that was answered is paid for, whatever fails after it — its price
 * cannot be told, the next text's detection fails, the reading it was made for breaks. Its tokens are kept once.
 */
import { describe, expect, it } from "vitest";
import { readByModel } from "../../src/channels/reply-reader.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { ToolCallApprovalDecisionDto } from "../../src/dto/standard/framework.js";
import { transcribed } from "../../src/files/model-file-transcriber-work.js";
import { answeredUsageOf } from "../../src/finops/charged-call.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { createLaunchDecider } from "../../src/flow/runtime/launch/launch-decider.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { meteredModel } from "../../src/graph/agent-loop/judge-model.js";
import { AIMessage, HumanMessage } from "../../src/langchain-adapter/messages.js";
import { ModelKind } from "../../src/llm/decision-errors.js";
import { modelDetectionOf } from "../../src/pii/detectors/model.js";
import { maskForModel, modelReadingMaskOf } from "../../src/pii/model-boundary.js";
import { placeholderReadingOf } from "../../src/pii/placeholder-reading.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { DetectionMode } from "../../src/pii/runtime-policy.js";
import { usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";

/** What a step is reported while `work` runs, and what `work` gave or threw. */
async function inStep<T>(work: () => Promise<T>) {
  const reported: UsageRecord[] = [];
  const services = { reportUsage: (record: UsageRecord) => void reported.push(record) };
  const outcome: unknown = await runInFrame({ ...testFrame(), services }, work).catch(
    (error: unknown) => error,
  );
  return { outcome, spent: reported.map((record) => [record.caller, record.inputTokens]) };
}

const answer = new AIMessage({
  content: "ok",
  usage_metadata: { input_tokens: 700, output_tokens: 40, total_tokens: 740 },
});
/** A model whose provider reported no cost and has no price for it: its call cannot be accounted. */
const unpriceable = {
  settings: { model: "m", maxTokens: 10 },
  model: { invoke: () => Promise.resolve(answer) },
};

describe("review 0.1.4 L4: an answered call that cannot be priced keeps its tokens", () => {
  it("goes to the sink unpriced, and the call fails as it did", () => {
    const sunk: UsageRecord[] = [];
    const sink = (records: readonly UsageRecord[]) => sunk.push(...records);

    expect(() =>
      answeredUsageOf({ caller: "judge:q", settings: unpriceable.settings, sink }, answer),
    ).toThrow(ConfigError.ModelCost);

    expect(sunk).toEqual([
      expect.objectContaining({
        caller: "judge:q",
        inputTokens: 700,
        outputTokens: 40,
        costSource: CostSource.Unpriced,
      }),
    ]);
  });

  it("a transcription", async () => {
    const file = { mediaType: "image/png", bytes: Buffer.from("A"), sha256: "s" };
    const options = { signal: new AbortController().signal, tenantId: "t" };

    const { outcome, spent } = await inStep(() => transcribed(unpriceable as never, file, options));

    expect(outcome).toBeInstanceOf(ConfigError.ModelCost);
    expect(spent).toEqual([["files:transcriber", 700]]);
  });

  it("a PII detection", async () => {
    const detect = modelDetectionOf("a-policy", unpriceable as never);

    const { outcome, spent } = await inStep(() => detect("text", []));

    expect(outcome).toBeInstanceOf(ConfigError.ModelCost);
    expect(spent).toEqual([["pii:a-policy", 700]]);
  });

  it("a launch decision", async () => {
    const chat = { bindTools: () => unpriceable.model };
    const decider = createLaunchDecider("desk", { kind: "llm", model: "m" }, {
      gateway: { chatModel: () => chat },
      chatDefaults: { maxTokens: 10 },
    } as never);
    const questions = [{ target: "a", prompt: "is it?" }];

    const { outcome, spent } = await inStep(() =>
      decider.decide({ input: "x", instructions: "decide", questions }),
    );

    expect(outcome).toMatchObject({ kind: "failed" });
    expect(spent).toEqual([["router:desk", 700]]);
  });

  it("a judge's call, on the judge's own spend", async () => {
    const spent: UsageRecord[] = [];
    const binding = { kind: ModelKind.Chat, model: "m", chat: unpriceable };
    const judge = meteredModel({ name: "q", binding: binding as never }, spent, undefined);

    await expect(judge.invoke("?")).rejects.toThrow(ConfigError.ModelCost);

    expect(spent.map((record) => [record.caller, record.inputTokens])).toEqual([["judge:q", 700]]);
  });
});

const detection = (caller: string): UsageRecord => ({
  ...ZERO_USAGE,
  caller,
  model: "m",
  provider: "p",
  inputTokens: 5,
  costUsd: usd(0.1),
  costSource: CostSource.Api,
});

/** A policy whose model detector is paid for every text, and fails on one that says `bad`. */
const detectorOf = (name: string, isFailing = true) => ({
  name,
  meta: { name, rules: [] },
  actions: new Map(),
  find: (text: string, _mode: DetectionMode) =>
    isFailing && text.includes("bad")
      ? Promise.reject(new Error("the detector is down"))
      : Promise.resolve({ findings: [], usage: [detection(name)] }),
  findNow: () => [],
  refusalOf: () => Promise.resolve(""),
});
const setOf = (...detectors: ReturnType<typeof detectorOf>[]) =>
  new PiiPolicySet(detectors as never, "field-key");

describe("review 0.1.4: a PII detection that was paid is kept when a later one fails", () => {
  const paid = [["one", 5]];

  it("over the messages of a request", async () => {
    const messages = [new HumanMessage("good"), new HumanMessage("bad")];

    const { outcome, spent } = await inStep(() =>
      maskForModel(setOf(detectorOf("one")), messages, {}),
    );

    expect(String(outcome)).toContain("the detector is down");
    expect(spent).toEqual(paid);
  });

  it("over the texts of a reading", async () => {
    const mask = modelReadingMaskOf(setOf(detectorOf("one")));

    const { spent } = await inStep(async () => mask?.(["good", "bad"]));

    expect(spent).toEqual(paid);
  });

  it("over the texts of an embedding", async () => {
    const { spent } = await inStep(() =>
      placeholderReadingOf(setOf(detectorOf("one")), ["good", "bad"]),
    );

    expect(spent).toEqual(paid);
  });

  it("of another policy that searched the same text", async () => {
    const set = setOf(detectorOf("one", false), detectorOf("two"));

    const { outcome, spent } = await inStep(() => set.mask("bad", {}, DetectionMode.WithModel));

    expect(String(outcome)).toContain("the detector is down");
    expect(spent).toEqual(paid);
  });
});

describe("review 0.1.4: a reply's reading that fails keeps what it had paid", () => {
  const read = (invoke: () => Promise<AIMessage>) =>
    readByModel(
      {
        channel: "c",
        interpreter: Object,
        name: "reader",
        answer: ToolCallApprovalDecisionDto,
        model: "m",
        instructions: "Read.",
      } as never,
      { ask: { tool: "wire" }, reply: "yes" },
      {
        gateway: { chatModel: () => ({ bindTools: () => ({ invoke }) }) } as never,
        settings: { model: "m", maxTokens: 10 },
        callbacks: [],
        pii: { policies: setOf(detectorOf("mask")), known: {} },
      },
    );

  it("the masking, when the call fails", async () => {
    const { outcome, spent } = await inStep(() => read(() => Promise.reject(new Error("503"))));

    expect(String(outcome)).toContain("503");
    expect(new Set(spent.map(([caller]) => caller))).toEqual(new Set(["mask"]));
  });

  it("the masking and the call, when the call cannot be priced", async () => {
    const { outcome, spent } = await inStep(() => read(() => Promise.resolve(answer)));

    expect(outcome).toBeInstanceOf(ConfigError.ModelCost);
    expect(spent.filter(([caller]) => caller === "channel-interpreter:reader")).toEqual([
      ["channel-interpreter:reader", 700],
    ]);
    expect(spent.some(([caller]) => caller === "mask")).toBe(true);
  });
});
