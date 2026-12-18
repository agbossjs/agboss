/**
 * #1366 (money-runtime shard) — what a child's record keeps of what its failure carried (its tool calls and steps),
 * a question role's runner that loads on its first visit only, and the key a pass lost to a takeover is kept under.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Text } from "../../../src/dto/index.js";
import { PiiAction } from "../../../src/index.js";
import { ChildExecutionStatus } from "../../../src/flow/runtime/child-records.js";
import { childRecordOf } from "../../../src/flow/runtime/child-exit.js";
import { LOST_PASSES_KEY } from "../../../src/flow/runtime/lost-pass-records.js";
import { lazyQuestionRunner } from "../../../src/flow/runtime/node-runner.js";
import { questionRunner } from "../../../src/flow/runtime/runners/question.js";

vi.mock("../../../src/flow/runtime/workflow-keys.js", () => ({
  recordOfNode: vi.fn((_records: unknown, id: string) => ({ node: id })),
}));
vi.mock("../../../src/flow/runtime/runners/question.js", () => ({ questionRunner: vi.fn() }));

const child = {
  identity: {
    executionId: "child-1",
    parentExecutionId: "p",
    rootExecutionId: "r",
    inheritedUsage: 0,
  },
  depth: 1,
  workflow: { name: "w" },
  launchedBy: { kind: "x" },
  start: "start",
  input: { in: 1 },
  records: { graph: { nodes: new Map(), dtos: new Map() } },
} as never;
const carried = {
  toolCalls: [{ carried: "tool" }],
  retrievals: [{ carried: "search" }],
  actionCalls: [{ carried: "action" }],
  a2aCalls: [{ carried: "a2a" }],
  judgeVerdicts: [],
  guardrailDecisions: [],
  steps: [{ carried: "step" }],
} as never;
const ended = (carriedRecords?: object) => ({
  status: ChildExecutionStatus.Failed,
  usage: [],
  ...(carriedRecords === undefined ? {} : { carried: carriedRecords }),
});

describe("#1366: the records a child that ended keeps", () => {
  it("a child with no state keeps what its failure carried, and no path or children", () => {
    const record = childRecordOf(child, undefined, ended(carried) as never);

    expect(record).toMatchObject({
      path: [],
      children: [],
      toolCalls: [{ carried: "tool" }],
      retrievals: [{ carried: "search" }],
      scope: [],
      outdatedValues: [],
      actionCalls: [{ carried: "action" }],
      a2aCalls: [{ carried: "a2a" }],
      steps: [{ carried: "step" }],
    });
  });

  it("a child with a state keeps its own, then what its failure carried of the visit that failed", () => {
    const state = {
      path: ["start", "agent"],
      toolCalls: [{ own: "tool" }],
      retrievals: [{ own: "search" }],
      scope: { v: { slot: "own" } },
      outdatedValues: [{ old: "value" }],
      actionCalls: [{ own: "action" }],
      a2aCalls: [{ own: "a2a" }],
      fileTranscripts: { "k:m:1:p": "own text" },
      stepRecords: [{ own: "step" }],
      children: [{ own: "child" }],
    } as never;

    const record = childRecordOf(child, state, ended(carried) as never);

    expect(record).toMatchObject({
      path: ["start", "agent"],
      toolCalls: [{ own: "tool" }, { carried: "tool" }],
      retrievals: [{ own: "search" }, { carried: "search" }],
      scope: [{ slot: "own" }],
      outdatedValues: [{ old: "value" }],
      actionCalls: [{ own: "action" }, { carried: "action" }],
      a2aCalls: [{ own: "a2a" }, { carried: "a2a" }],
      fileTranscripts: { "k:m:1:p": "own text" },
      steps: [{ own: "step" }, { carried: "step" }],
      children: [{ own: "child" }],
    });
  });

  it("a failure that carried nothing adds nothing", () => {
    const state = {
      path: [],
      toolCalls: [{ own: "tool" }],
      retrievals: [],
      scope: {},
      outdatedValues: [],
      actionCalls: [],
      a2aCalls: [],
      fileTranscripts: {},
      stepRecords: [],
      children: [],
    } as never;

    expect(childRecordOf(child, state, ended() as never)).toMatchObject({
      toolCalls: [{ own: "tool" }],
      actionCalls: [],
      a2aCalls: [],
      steps: [],
    });
    // no transcription made: the key is absent, as in a record 0.1.3 kept (#1586)
    expect("fileTranscripts" in childRecordOf(child, state, ended() as never)).toBe(false);
    expect(childRecordOf(child, undefined, ended() as never)).toMatchObject({
      toolCalls: [],
      steps: [],
    });
  });
});

describe("#1366: a question role's runner", () => {
  beforeEach(() => {
    vi.mocked(questionRunner).mockReset();
  });

  it("is made on its first visit and no sooner, once, and every visit runs it", async () => {
    const run = vi.fn((_state: unknown, _config: unknown) => Promise.resolve({ ran: true }));
    vi.mocked(questionRunner).mockReturnValue(run as never);
    const node = { id: "ask" } as never;
    const deps = { deps: true } as never;
    const budgets = { budgets: true } as never;

    const lazy = lazyQuestionRunner(node, deps, budgets);
    expect(questionRunner).not.toHaveBeenCalled();
    const first = await lazy({ visit: 1 } as never, { c: 1 } as never);
    const second = await lazy({ visit: 2 } as never, undefined);

    expect(first).toEqual({ ran: true });
    expect(second).toEqual({ ran: true });
    expect(questionRunner).toHaveBeenCalledExactlyOnceWith(node, deps, budgets);
    expect(run).toHaveBeenNthCalledWith(1, { visit: 1 }, { c: 1 });
    expect(run).toHaveBeenNthCalledWith(2, { visit: 2 }, undefined);
  });
});

describe("#1366: the lost passes' key", () => {
  it("is the one the state keeps them under: a recovery reads it by this name", () => {
    expect(LOST_PASSES_KEY).toBe("agbossLostPasses");
  });
});

describe("#1586: what a child's own data outlives it as", () => {
  class MessageDto {
    @Text({ prompt: "the text" })
    text!: string;

    @Text({ prompt: "the author", sensitive: PiiAction.mask() })
    author!: string;
  }
  const SECRET = "zoe-7-secret";
  const message = { text: "hi", author: SECRET };
  const withDtos = {
    ...(child as object),
    records: { graph: { nodes: new Map(), dtos: new Map([["MessageDto", MessageDto]]) } },
  } as never;

  it("its scope, outdated values and action and A2A calls hold the sensitive fields as their mask; the rest is as it was", () => {
    const state = {
      path: [],
      toolCalls: [],
      retrievals: [],
      scope: { v: { valueId: "v", slot: "MessageDto", value: message } },
      outdatedValues: [{ valueId: "o", slot: "MessageDto", value: message }],
      actionCalls: [
        { input: { message }, output: message, status: "succeeded" },
        { input: { message }, status: "failed" },
      ],
      a2aCalls: [
        { input: message, output: { text: "answer" }, status: "succeeded" },
        { input: { taskId: "t" }, status: "failed" },
      ],
      fileTranscripts: {},
      stepRecords: [],
      children: [],
    } as never;

    const record = childRecordOf(withDtos, state, ended() as never);

    expect(JSON.stringify(record)).not.toContain(SECRET);
    expect(record.scope).toEqual([
      { valueId: "v", slot: "MessageDto", value: { text: "hi", author: "<author>" } },
    ]);
    expect(record.outdatedValues?.[0]?.value).toEqual({ text: "hi", author: "<author>" });
    expect(record.actionCalls?.[0]).toMatchObject({
      input: { message: { text: "hi", author: "<author>" } },
      output: { text: "hi", author: "<author>" },
    });
    // a call that gave no output has none after the mask either
    expect("output" in (record.actionCalls?.[1] ?? {})).toBe(false);
    expect(record.a2aCalls?.[0]).toMatchObject({
      input: { text: "hi", author: "<author>" },
      output: { text: "answer" },
    });
    expect(record.a2aCalls?.[1]).toMatchObject({ input: { taskId: "t" }, status: "failed" });
  });

  it("a child with no state keeps its failure's calls, none of its own", () => {
    const failed = { ...(carried as object), actionCalls: [{ input: { message } }] };

    const record = childRecordOf(withDtos, undefined, ended(failed) as never);

    expect(record).toMatchObject({ scope: [], outdatedValues: [] });
    expect(JSON.stringify(record.actionCalls)).not.toContain(SECRET);
  });
});
