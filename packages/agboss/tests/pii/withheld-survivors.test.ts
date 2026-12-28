/**
 * Focused behavioral tests for `pii-withheld` shard survivors in `answer-spend`, `staged-files`,
 * `ran-call`, `withheld-advice`, `withheld-answer`, and `invalid-output`.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { FileError } from "../../src/core/error-families/remote-errors.js";
import { answerMaskOf, checkedAnswer, sentToGuardrail } from "../../src/files/answer-spend.js";
import { FileRefusal, FileUnavailableReason } from "../../src/files/file-errors.js";
import { StagedFiles } from "../../src/files/staged-files.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import {
  CarriedOrder,
  carryRecords,
  type CarriedRecords,
} from "../../src/flow/runtime/carried-records.js";
import { ranCallOf } from "../../src/graph/agent-loop/ran-call.js";
import { adviceOf } from "../../src/graph/agent-loop/withheld-advice.js";
import {
  ANSWER_WITHHELD,
  AnswerUnreadError,
  isStop,
  reportWithheld,
  savedOrWithheld,
  withheldCall,
  withheldOutput,
  withheldSearches,
} from "../../src/graph/agent-loop/withheld-answer.js";
import { ToolAnswerWithheldReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { PiiKind, ToolCallDecision } from "../../src/index.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { InvalidToolOutputError } from "../../src/tools/invalid-output.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { RagCallMode } from "../../src/flow/runtime/rag-calls.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { bytes, kilobytes, usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { testFrame } from "../helpers/frame.js";

const USAGE: UsageRecord = {
  ...ZERO_USAGE,
  provider: "test-provider",
  caller: "guardrail:a",
  model: "m",
  costUsd: usd(0.2),
  costSource: CostSource.Api,
};

describe("answer-spend", () => {
  it("answerMaskOf returns undefined for empty sets and wraps detection failures in AnswerUnreadError", async () => {
    expect(answerMaskOf(undefined, {})).toBeUndefined();
    expect(answerMaskOf(new PiiPolicySet([], "k"), {})).toBeUndefined();

    const failing = runtimePolicyOf({
      meta: { name: "bad-pii-policy", rules: [PiiKind.Email.mask()], deps: [] },
      instance: {},
      key: "k",
    });
    vi.spyOn(failing, "find").mockRejectedValueOnce(new Error("detector down"));
    const mask = answerMaskOf(new PiiPolicySet([failing], "k"), {});
    expect(mask).toBeDefined();
    await expect(mask?.mask("alice@example.com", {})).rejects.toBeInstanceOf(AnswerUnreadError);
  });

  it("checkedAnswer records spent usage once and preserves non-AnswerUnreadError", async () => {
    const spent: UsageRecord[] = [];
    const guardrail = {
      guardrail: { name: "g", isModel: false },
      decide: (_checked: unknown, paid: UsageRecord[]) => {
        paid.push(USAGE);
        return Promise.reject(Object.assign(new Error("guardrail failed"), { usage: [USAGE] }));
      },
    };
    const caught = await checkedAnswer(
      [guardrail as never],
      { kind: "tool", content: "hi", side: "output" } as never,
      undefined as never,
      spent,
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(AnswerUnreadError);
    expect((caught as AnswerUnreadError).usage).toEqual([]);
    expect(spent).toEqual([USAGE]);

    const cancelSpent: UsageRecord[] = [];
    const cancel = new ExecutionCancelledError({ message: "stop" });
    const cancelGuardrail = {
      guardrail: { name: "g", isModel: false },
      decide: () => Promise.reject(cancel),
    };
    await expect(
      checkedAnswer(
        [cancelGuardrail as never],
        { kind: "tool", content: "hi", side: "output" } as never,
        undefined as never,
        cancelSpent,
      ),
    ).rejects.toBe(cancel);

    const unreadSpent: UsageRecord[] = [];
    const unreadCause = new Error("unread inner");
    const unreadGuardrail = {
      guardrail: { name: "g", isModel: false },
      decide: (_checked: unknown, paid: UsageRecord[]) => {
        paid.push(USAGE);
        return Promise.reject(new AnswerUnreadError([USAGE], unreadCause));
      },
    };
    const unreadCaught = await checkedAnswer(
      [unreadGuardrail as never],
      { kind: "tool", content: "hi", side: "output" } as never,
      undefined as never,
      unreadSpent,
    ).catch((error: unknown) => error);
    expect(unreadCaught).toBeInstanceOf(AnswerUnreadError);
    expect((unreadCaught as AnswerUnreadError).usage).toEqual([]);
    expect((unreadCaught as AnswerUnreadError).cause).toBe(unreadCause);
    expect(unreadSpent).toEqual([USAGE]);
  });

  it("sentToGuardrail returns empty object when none carried and decisions when carried", async () => {
    expect(sentToGuardrail(new Error("plain"))).toEqual({});
    const cause = new Error("with decision");
    const decision = { guardrail: "g1", outcome: "pass" } as never;
    const records: CarriedRecords = {
      toolCalls: [],
      retrievals: [],
      actionCalls: [],
      a2aCalls: [],
      judgeVerdicts: [],
      guardrailDecisions: [decision],
      steps: [],
    };
    const frame = testFrame();
    const out = await runInFrame(frame, () => {
      carryRecords(cause, records, CarriedOrder.After);
      return Promise.resolve(sentToGuardrail(cause));
    });
    expect(out).toEqual({ decisions: [decision] });
  });
});

describe("staged-files", () => {
  it("delegates lifecycle methods to the wrapped store, falls back to store bytes, and clears held files on save", async () => {
    const db = new InMemoryDatabase();
    const inner = new InMemoryFileRepository(db);
    const owner = { tenantId: "t1", ownerId: "e1" };
    const stored = {
      ...owner,
      fileId: "existing",
      bytes: new Uint8Array([9, 8]),
      mediaType: "text/plain",
      sha256: "b".repeat(64),
      sizeBytes: bytes(2),
      createdAt: new Date(0),
    };
    await inner.save(stored);
    const saveSpy = vi.spyOn(inner, "save");
    const pingSpy = vi.spyOn(inner, "ping");
    const completeSpy = vi.spyOn(inner, "markOwnerCompleted");
    const expiredSpy = vi.spyOn(inner, "deleteExpired");
    const orphansSpy = vi.spyOn(inner, "deleteOrphans");
    const ownerSpy = vi.spyOn(inner, "deleteByOwner");

    const staged = new StagedFiles();
    const over = staged.over(inner);
    expect(await over.findBytes({ tenantId: "t1", fileId: "existing" })).toEqual(
      new Uint8Array([9, 8]),
    );

    const fresh = { ...stored, fileId: "fresh", bytes: new Uint8Array([1]) };
    await over.save(fresh);
    await staged.save();
    await staged.save();
    expect(saveSpy).toHaveBeenCalledTimes(1);

    await over.ping();
    await over.markOwnerCompleted({ ...owner, workflow: "wf", completedAt: new Date(0) });
    expect(await over.deleteExpired({ now: new Date(0), cutoffsByWorkflow: new Map() })).toBe(0);
    expect(
      await over.deleteOrphans({ createdBefore: new Date(0), isLive: () => Promise.resolve(true) }),
    ).toBe(0);
    await over.deleteByOwner(owner);
    expect(pingSpy).toHaveBeenCalledTimes(1);
    expect(completeSpy).toHaveBeenCalledTimes(1);
    expect(expiredSpy).toHaveBeenCalledTimes(1);
    expect(orphansSpy).toHaveBeenCalledTimes(1);
    expect(ownerSpy).toHaveBeenCalledTimes(1);
  });

  it("runtimeOver returns undefined when absent, wraps context store with staged files, and keys by tenant and fileId", async () => {
    const db = new InMemoryDatabase();
    const inner = new InMemoryFileRepository(db);
    const staged = new StagedFiles();
    expect(staged.runtimeOver(undefined)).toBeUndefined();

    const baseRuntime = asFixture<Parameters<StagedFiles["runtimeOver"]>[0]>({
      agent: "alpha",
      context: () => ({ store: inner, tenantId: "t1", ownerId: "e1" }),
    });
    const wrapped = staged.runtimeOver(baseRuntime);
    expect(wrapped).toBeDefined();
    expect(wrapped?.agent).toBe("alpha");
    const store = wrapped?.context().store;
    expect(store).toBeDefined();

    const meta = {
      ownerId: "e1",
      mediaType: "text/plain",
      sha256: "c".repeat(64),
      sizeBytes: bytes(1),
      createdAt: new Date(0),
    };
    await store?.save({ ...meta, tenantId: "t1", fileId: "same", bytes: new Uint8Array([1]) });
    await store?.save({ ...meta, tenantId: "t2", fileId: "same", bytes: new Uint8Array([2]) });
    await store?.save({ ...meta, tenantId: "t1", fileId: "other", bytes: new Uint8Array([3]) });

    expect(await store?.findBytes({ tenantId: "t1", fileId: "same" })).toEqual(new Uint8Array([1]));
    expect(await store?.findBytes({ tenantId: "t2", fileId: "same" })).toEqual(new Uint8Array([2]));
    expect(await store?.findBytes({ tenantId: "t1", fileId: "other" })).toEqual(
      new Uint8Array([3]),
    );
  });
});

describe("ran-call", () => {
  const baseDeps = () =>
    asFixture<Parameters<typeof ranCallOf>[0]>({
      agent: { name: "alpha" },
      interceptors: () => [],
      inlineFiles: undefined,
    });
  const baseTask = () =>
    asFixture<Parameters<typeof ranCallOf>[1]>({
      callId: "c1",
      tool: "pay",
      args: {},
    });
  const baseClosing = (preparedKind: "ready" | "invalid" = "ready") =>
    asFixture<Parameters<typeof ranCallOf>[2]>({
      tool: { name: "pay", output: z.object({ ok: z.boolean() }) },
      set: {
        isEmpty: false,
        fieldKey: "k",
        previous: {},
        mask: () => Promise.resolve({ masked: { text: "ok", tokens: {}, blocked: [] }, usage: [] }),
        maskCacheKeyOf: (text: string) => `k:${text}`,
        refusalError: () => Promise.resolve(undefined),
      },
      callId: "c1",
      prepared: { kind: preparedKind, args: {} },
      maxResultSize: kilobytes(1),
    });
  const step = asFixture<Parameters<typeof ranCallOf>[3]["step"]>({ nodeId: "pay" });

  it("passes scope to after hooks, stops on block decisions, and rethrows execution stops", async () => {
    const seen: unknown[] = [];
    const blockingHook = {
      name: "blocker",
      instance: {
        afterAnyToolError: (call: { agent: string; callId: string }) => {
          seen.push({ agent: call.agent, callId: call.callId });
          return Promise.resolve(ToolCallDecision.block("nope"));
        },
      },
      meta: { name: "blocker" },
      before: new Map(),
      after: new Map(),
      afterError: new Map(),
    };
    const deps = asFixture<Parameters<typeof ranCallOf>[0]>({
      agent: { name: "alpha" },
      interceptors: () => [blockingHook],
      inlineFiles: undefined,
    });
    const blocked = await ranCallOf(deps, baseTask(), baseClosing(), {
      output: { kind: "error", message: "boom" },
      step,
      staged: new StagedFiles(),
    });
    expect(seen).toMatchObject([{ agent: { kind: "agent", name: "alpha" }, callId: "c1" }]);
    expect(blocked.stop).toMatchObject({ kind: "blocked", reason: "nope" });
    expect(blocked.closed).toMatchObject({
      piiTokens: {},
      piiMasked: {},
      isTruncated: false,
      usage: [],
    });

    const cancel = new ExecutionCancelledError({ message: "stop" });
    const cancellingDeps = asFixture<Parameters<typeof ranCallOf>[0]>({
      agent: { name: "alpha" },
      interceptors: () => [
        {
          name: "canceller",
          instance: { afterAnyToolError: () => Promise.reject(cancel) },
          meta: { name: "canceller" },
          before: new Map(),
          after: new Map(),
          afterError: new Map(),
        },
      ],
      inlineFiles: undefined,
    });
    await expect(
      ranCallOf(cancellingDeps, baseTask(), baseClosing(), {
        output: { kind: "error", message: "boom" },
        step,
        staged: new StagedFiles(),
      }),
    ).rejects.toBe(cancel);
  });

  it("withholds invalid-input detection failure (isReply: false), invalid output, and skips offload on error output", async () => {
    const offload = vi.fn(() => Promise.resolve());
    const deps = asFixture<Parameters<typeof ranCallOf>[0]>({
      agent: { name: "alpha" },
      interceptors: () => [],
      inlineFiles: { offload },
    });

    const invalidInputClosing = baseClosing("invalid");
    if (invalidInputClosing.set === undefined) throw new Error("expected policy set");
    vi.spyOn(invalidInputClosing.set, "mask").mockRejectedValueOnce(new Error("det-fail"));
    await expect(
      ranCallOf(deps, baseTask(), invalidInputClosing, {
        output: { kind: "ok", value: "bad input" },
        step,
        staged: new StagedFiles(),
      }),
    ).rejects.toThrow("det-fail");

    const invalidGuided = await ranCallOf(baseDeps(), baseTask(), invalidInputClosing, {
      output: { kind: "ok", value: "bad input", guide: "fix input" },
      step,
      staged: new StagedFiles(),
    });
    expect(invalidGuided.reminders?.reminders).toEqual(["fix input"]);

    const okWithoutInlineFiles = await ranCallOf(baseDeps(), baseTask(), baseClosing(), {
      output: { kind: "ok", value: { ok: true } },
      step,
      staged: new StagedFiles(),
    });
    expect(okWithoutInlineFiles.closed.isWithheld).toBeUndefined();

    const invalidOutput = await ranCallOf(baseDeps(), baseTask(), baseClosing(), {
      output: {
        kind: "error",
        message: "bad output",
        cause: new InvalidToolOutputError({ issues: [{ path: ["x"], code: "invalid_type" }] }),
      },
      step,
      staged: new StagedFiles(),
    });
    expect(invalidOutput.closed.isWithheld).toBe(true);
    expect(invalidOutput.closed.withheld?.reason).toBe(ToolAnswerWithheldReason.Output);
    expect(offload).not.toHaveBeenCalled();

    const errorOutput = await ranCallOf(deps, baseTask(), baseClosing(), {
      output: { kind: "error", message: "tool failed" },
      step,
      staged: new StagedFiles(),
    });
    expect(errorOutput.closed.isWithheld).toBeUndefined();
    expect(offload).not.toHaveBeenCalled();

    const okWithInvalidCause = await ranCallOf(baseDeps(), baseTask(), baseClosing(), {
      output: asFixture<Parameters<typeof ranCallOf>[3]["output"]>({
        kind: "ok",
        value: { ok: true },
        cause: new InvalidToolOutputError({ issues: [] }),
      }),
      step,
      staged: new StagedFiles(),
    });
    expect(okWithInvalidCause.closed.isWithheld).toBeUndefined();
  });
});

describe("withheld-advice, withheld-answer, and invalid-output", () => {
  it("adviceOf returns undefined for unrelated FileError reasons", () => {
    expect(adviceOf(new FileError.Refused({ refusal: FileRefusal.TooLarge }))).toBeUndefined();
    expect(
      adviceOf(new FileError.Unavailable({ reason: FileUnavailableReason.NotFound })),
    ).toBeUndefined();
  });

  it("AnswerUnreadError, InvalidToolOutputError, ANSWER_WITHHELD, isStop, withheldOutput, withheldCall, and withheldSearches", () => {
    const unread = new AnswerUnreadError([], undefined);
    expect(unread.name).toBe("AnswerUnreadError");
    expect(unread.message).toBe("a tool's answer could not be made ready for its model");
    expect(ANSWER_WITHHELD).toBe("<withheld: the tool ran, its answer could not be made ready>");
    expect(new InvalidToolOutputError({ issues: [] }).message).toBe(
      "the tool's output does not fit its output DTO",
    );

    const fenced = new ExecutionError.Fenced({
      scopeKey: "t1:e1",
      tenantId: "t1",
      leaseExecutionId: "e1",
      token: 1,
    });
    expect(isStop(fenced, ToolAnswerWithheldReason.Detection)).toBe(true);

    expect(withheldOutput(undefined)).toEqual({ kind: "ok", value: ANSWER_WITHHELD });
    const meshLimit = new LimitError.MeshLoop({
      meshEntry: asFixture({ application: "a", workflow: "w", version: "1.0.0", start: "s" }),
      callChain: [],
      isRemote: true,
    });
    expect(withheldOutput({ kind: "error", message: "raw", cause: meshLimit })).toEqual({
      kind: "error",
      message: ANSWER_WITHHELD,
      cause: meshLimit,
    });

    const called = withheldCall(
      { name: "pay" },
      {
        closed: { content: "x", piiTokens: {}, piiMasked: {}, usage: [], isTruncated: false },
        output: { kind: "ok", value: "raw" },
      },
      {
        content: "w",
        piiTokens: {},
        piiMasked: {},
        usage: [],
        isTruncated: false,
        isWithheld: true,
      },
    );
    expect(called.output).toEqual({ kind: "ok", value: ANSWER_WITHHELD });

    const searches = withheldSearches([
      asFixture({
        rag: "kb",
        callId: "c1",
        query: "secret",
        agent: "alpha",
        mode: RagCallMode.Tool,
        results: [{ text: "t", source: "s" }],
      }),
    ]);
    expect(searches[0]?.results).toEqual([{ text: ANSWER_WITHHELD, source: ANSWER_WITHHELD }]);
  });

  it("savedOrWithheld handles missing output, non-AnswerUnreadError, and decisions presence", async () => {
    const tool = { name: "pay" };
    const ready = asFixture<Parameters<typeof savedOrWithheld>[2]>({
      callId: "c1",
      piiKey: "k",
      prepared: { kind: "ready" },
    });
    const baseCall = asFixture<Parameters<typeof savedOrWithheld>[3]>({
      closed: { content: "x", piiTokens: {}, piiMasked: {}, usage: [], isTruncated: false },
      step: { nodeId: "pay" },
      output: undefined,
    });
    const err = new Error("raw-record-err");
    const recordOnce = vi.fn().mockImplementationOnce(() => {
      throw err;
    });
    await expect(
      savedOrWithheld({}, tool, ready, baseCall, {
        recordOf: recordOnce,
        save: () => Promise.resolve(),
      }),
    ).rejects.toBe(err);
    expect(recordOnce).toHaveBeenCalledTimes(1);

    const invalid = asFixture<Parameters<typeof savedOrWithheld>[2]>({
      callId: "c1",
      piiKey: "k",
      prepared: { kind: "invalid" },
    });
    const recordInvalidOnce = vi.fn().mockImplementationOnce(() => {
      throw err;
    });
    await expect(
      savedOrWithheld(
        {},
        tool,
        invalid,
        { ...baseCall, output: { kind: "ok", value: "x" } },
        {
          recordOf: recordInvalidOnce,
          save: () => Promise.resolve(),
        },
      ),
    ).rejects.toBe(err);
    expect(recordInvalidOnce).toHaveBeenCalledTimes(1);

    const cancel = new ExecutionCancelledError({ message: "stop" });
    const recordCancelOnce = vi.fn().mockImplementationOnce(() => {
      throw cancel;
    });
    await expect(
      savedOrWithheld(
        {},
        tool,
        ready,
        { ...baseCall, output: { kind: "ok", value: "raw" } },
        {
          recordOf: recordCancelOnce,
          save: () => Promise.resolve(),
        },
      ),
    ).rejects.toBe(cancel);
    expect(recordCancelOnce).toHaveBeenCalledTimes(1);

    const noDecisions = await savedOrWithheld(
      {},
      tool,
      ready,
      { ...baseCall, output: { kind: "ok", value: "raw" } },
      {
        recordOf: (call) => {
          if (call.closed.isWithheld !== true) throw new Error("bad");
          return {} as never;
        },
        save: () => Promise.resolve(),
      },
    );
    expect("decisions" in noDecisions.ended).toBe(false);

    const decision = { guardrail: "g", outcome: "pass" } as never;
    const withDecisions = await savedOrWithheld(
      {},
      tool,
      ready,
      { ...baseCall, output: { kind: "ok", value: "raw" }, decisions: [decision] },
      {
        recordOf: (call) => {
          if (call.closed.isWithheld !== true) throw new Error("bad");
          return {} as never;
        },
        save: () => Promise.resolve(),
      },
    );
    expect(withDecisions.ended.decisions).toEqual([decision]);
  });

  it("reportWithheld formats output issues safely, omits advice when absent, and handles missing frame, log, and lease hooks", async () => {
    const tool = {
      name: "pay",
      output: z.object({ known: z.string(), when: z.date(), [Symbol("sym")]: z.string() }),
    };
    const closed = {
      content: "w",
      piiTokens: {},
      piiMasked: {},
      usage: [],
      isTruncated: false,
      isWithheld: true as const,
      withheld: {
        reason: ToolAnswerWithheldReason.Output,
        cause: new InvalidToolOutputError({
          issues: [
            { path: ["known", 0, "secretKey"], code: "invalid_type" },
            { path: ["when"], code: "invalid_date" },
          ],
        }),
      },
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    reportWithheld(log, tool, "c1", closed);
    expect(log.error).not.toHaveBeenCalled();

    const frame = testFrame();
    await runInFrame({ ...frame, execution: { ...frame.execution, lease: undefined } }, () => {
      reportWithheld(undefined, tool, "c1", closed);
      reportWithheld(log, tool, "c1", closed);
      return Promise.resolve();
    });
    expect(log.error).toHaveBeenCalledWith(
      "tool.answer-withheld",
      'the tool "pay" ran, and its answer is withheld from its model (output): InvalidToolOutputError',
      expect.objectContaining({
        attributes: {
          tool: "pay",
          reason: "output",
          error: "InvalidToolOutputError",
          issues: "known[0].?: invalid_type; when: invalid_date",
        },
      }),
    );

    const plainClosed = {
      ...closed,
      withheld: { reason: ToolAnswerWithheldReason.Detection, cause: new Error("plain") },
    };
    log.error.mockClear();
    await runInFrame({ ...frame, execution: { ...frame.execution, lease: {} as never } }, () => {
      reportWithheld(log, tool, "c1", plainClosed);
      return Promise.resolve();
    });
    const attrs = (log.error.mock.calls[0]?.[2] as { attributes: Record<string, unknown> })
      .attributes;
    expect("advice" in attrs).toBe(false);
  });
});
