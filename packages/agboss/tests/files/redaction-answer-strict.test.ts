/**
 * #899 (second review of #1809): an empty list is the evidence that a file is safe, so only an answer that is one
 * regions list and nothing else, of a call its model finished, is read — at both looks. Every answered call is
 * counted, one that cannot be priced too.
 */
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { sha256Of, type FileContent } from "../../src/files/file-bytes.js";
import { transcribed } from "../../src/files/model-file-transcriber-work.js";
import { redacted } from "../../src/files/model-image-redactor-work.js";
import { CostSource, type UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { AIMessage } from "../../src/langchain-adapter/messages.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { PiiKind } from "../../src/pii/kinds.js";
import { seconds, usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";

const REGION = '{"regions":[{"target":"card-number","x":0.1,"y":0.1,"w":0.2,"h":0.2}]}';
const NONE = '{"regions":[]}';
const fence = (json: string) => `\`\`\`json\n${json}\n\`\`\``;

const UNPRICED = {
  model: "test/redactor",
  temperature: 0,
  maxTokens: 100,
  thinking: "default" as const,
  cache: true,
  timeout: seconds(1),
  maxRetries: 0,
};
const PRICED = { ...UNPRICED, price: { inputPerMillion: usd(1), outputPerMillion: usd(1) } };

interface Answer {
  readonly text: string;
  readonly metadata?: Record<string, unknown>;
}

/** A model that gives these answers in turn, a million tokens read by each call. */
function modelOf(answers: readonly Answer[]) {
  const model = new FakeListChatModel({ responses: ["unused"] });
  const left = [...answers];
  model.invoke = () => {
    const { text, metadata = {} } = left.shift() ?? { text: "no more answers" };
    const usage_metadata = { input_tokens: 1_000_000, output_tokens: 0, total_tokens: 1_000_000 };
    const message = new AIMessage({ content: text, usage_metadata, response_metadata: metadata });
    return Promise.resolve(message as never);
  };
  return { model, made: () => answers.length - left.length };
}

async function image(): Promise<FileContent> {
  const bytes = await sharp({
    create: { width: 200, height: 100, channels: 3, background: "#ffffff" },
  })
    .png()
    .toBuffer();
  return { mediaType: "image/png", bytes, sha256: sha256Of(bytes) };
}

const signal = new AbortController().signal;

async function looked(answers: readonly Answer[], settings: typeof UNPRICED = PRICED) {
  const { model, made } = modelOf(answers);
  const billed: UsageRecord[] = [];
  const site = {
    tallySpend: (records: readonly UsageRecord[]) => void billed.push(...records),
    beforeModelCall: () => undefined,
    refuseFound: () => Promise.resolve(),
    isVerified: true,
  };
  const options = { targets: [PiiKind.CardNumber], values: [], signal, tenantId: "t" };
  let error: unknown;
  const copy = await redacted(
    { model, settings },
    "reader-agent",
    await image(),
    options,
    undefined,
    undefined,
    site,
  ).catch((thrown: unknown) => {
    error = thrown;
  });
  return { copy, error, made: made(), billed };
}

const AMBIGUOUS: readonly [string, Answer][] = [
  ["a refusal around a fenced empty list", { text: `I did not check it.\n${fence(NONE)}` }],
  ["two fenced lists", { text: `${fence(NONE)}\nOn a closer look:\n${fence(REGION)}` }],
  ["two fenced lists with nothing between", { text: `${fence(NONE)}\n${fence(REGION)}` }],
  ["a leak told in prose after the list", { text: `${fence(NONE)}\n"56782" is still readable` }],
  ["prose before a bare list", { text: `Checked: ${NONE}` }],
  ["two bare lists", { text: `${NONE}${REGION}` }],
  ["a fence that is not closed", { text: `\`\`\`json\n${NONE}` }],
  ["another key after the list", { text: '{"regions":[],"error":"could not be read"}' }],
  ["another key before the list", { text: '{"error":"could not be read","regions":[]}' }],
  ["regions twice, the last one empty", { text: `${REGION.slice(0, -1)},"regions":[]}` }],
  ["a list in a list", { text: `[${NONE}]` }],
  ["an entry that is no region", { text: '{"regions":[null]}' }],
  ["an empty answer", { text: "" }],
  ["stopped by a content filter", { text: NONE, metadata: { finish_reason: "content_filter" } }],
  ["cut at the output limit", { text: NONE, metadata: { finish_reason: "length" } }],
  ["cut, in a provider's own word", { text: NONE, metadata: { finish_reason: "max_tokens" } }],
  ["stopped to call a tool", { text: NONE, metadata: { finish_reason: "tool_calls" } }],
  [
    "paused, a stop its driver has no word for",
    { text: NONE, metadata: { stop_reason: "pause_turn" } },
  ],
  ["stopped for a reason nobody knows", { text: NONE, metadata: { finish_reason: "error" } }],
];

describe("an answer that is not one finished regions list is refused, and billed", () => {
  it.each(AMBIGUOUS)("at the second look: %s — 2 made, 2 billed", async (_what, answer) => {
    const { copy, error, made, billed } = await looked([{ text: REGION }, answer]);

    expect(copy).toBeUndefined();
    expect(error).toBeInstanceOf(StepError.FileMaskingFailed);
    expect((error as StepError.FileMaskingFailed).reason).toContain("answer is not usable");
    expect([made, billed.length]).toEqual([2, 2]);
  });

  it.each(AMBIGUOUS)("at the first look: %s — 1 made, 1 billed", async (_what, answer) => {
    const { copy, error, made, billed } = await looked([answer, { text: NONE }]);

    expect(copy).toBeUndefined();
    expect(error).toBeInstanceOf(StepError.FileMaskingFailed);
    expect([made, billed.length]).toEqual([1, 1]);
  });

  it("the reason names how the call ended by the framework's word, never the provider's", async () => {
    const cut = await looked([{ text: NONE, metadata: { finish_reason: "max_tokens" } }]);
    const odd = await looked([{ text: NONE, metadata: { finish_reason: "Dana Cohen" } }]);

    expect((cut.error as StepError.FileMaskingFailed).reason).toMatch(/not finished: length$/u);
    expect((odd.error as StepError.FileMaskingFailed).reason).toMatch(/not finished: unknown$/u);
  });
});

describe("an answer that is one finished regions list passes", () => {
  it.each<[string, Answer]>([
    ["bare", { text: NONE }],
    ["with white space", { text: ' \n{ "regions" : [ ] }\n' }],
    ["in one fence", { text: fence(NONE) }],
    ["in one unlabeled fence", { text: `\`\`\`\n${NONE}\n\`\`\`\n` }],
    ["finished", { text: NONE, metadata: { finish_reason: "stop" } }],
    ["finished, in a provider's own word", { text: NONE, metadata: { finish_reason: "end_turn" } }],
    ["finished, told as a stop reason", { text: NONE, metadata: { stop_reason: "end_turn" } }],
    ["with no reason given", { text: NONE, metadata: { finish_reason: null } }],
  ])("%s", async (_what, answer) => {
    const { copy, error, billed } = await looked([{ text: REGION }, answer]);

    expect(error).toBeUndefined();
    expect(copy?.found).toEqual([PiiKind.CardNumber]);
    expect(billed).toHaveLength(2);
  });
});

describe("an answered call that cannot be priced is counted by its tokens, and fails as it did", () => {
  const tokens = { costSource: CostSource.Unpriced, costUsd: 0, inputTokens: 1_000_000 };

  it("a redaction's", async () => {
    const { error, made, billed } = await looked([{ text: REGION }], UNPRICED);

    expect(error).toBeInstanceOf(StepError.FileMaskingFailed);
    expect(made).toBe(1);
    expect(billed).toMatchObject([{ ...tokens, caller: "files:redactor" }]);
    expect(billed).toHaveLength(1);
  });

  it("a transcription's", async () => {
    const { model } = modelOf([{ text: "the text" }]);
    const reported: UsageRecord[] = [];
    const services = { reportUsage: (record: UsageRecord) => void reported.push(record) };

    const error = await runInFrame({ ...testFrame(), services }, async () =>
      transcribed({ model, settings: UNPRICED }, await image(), { signal, tenantId: "t" }),
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ConfigError.ModelCost);
    expect(reported).toMatchObject([{ ...tokens, caller: "files:transcriber" }]);
    expect(reported).toHaveLength(1);
  });
});
