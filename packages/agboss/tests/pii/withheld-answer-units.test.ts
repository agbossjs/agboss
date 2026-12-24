/** #1763: which failures of a detection withhold a tool's answer, and which end the step as before. */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { HeldStepError } from "../../src/flow/runtime/hold-errors.js";
import { closedCallOf, type CallClosing } from "../../src/graph/agent-loop/call-reminders.js";
import { storedCallOf } from "../../src/graph/agent-loop/stored-call.js";
import type { GuardedCall } from "../../src/graph/agent-loop/call-records.js";
import {
  ANSWER_WITHHELD,
  AnswerUnreadError,
  onAnswer,
  readAnswer,
  savedOrWithheld,
  withheldOutput,
} from "../../src/graph/agent-loop/withheld-answer.js";
import { StagedFiles } from "../../src/files/staged-files.js";
import { erasedWriteOf } from "../../src/infrastructure/erasure-write.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { ToolTimeoutError } from "../../src/tools/index.js";
import { recordToolAnswerWithheld } from "../../src/app/tool-answer-withheld.js";
import {
  ToolAnswerWithheldReason,
  type ExecutionAuditEventRecord,
} from "../../src/infrastructure/execution-audit-log.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { bytes, kilobytes, seconds, usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";

const SPENT: UsageRecord = {
  ...ZERO_USAGE,
  provider: "test-provider",
  caller: "pii:people",
  model: "m",
  costUsd: usd(0.5),
  costSource: CostSource.Api,
};

const failing = (error: Error) => () => Promise.reject(error);

/** The closing of one call whose detector throws `error`. */
const closingOf = (error: Error): CallClosing =>
  ({
    set: {
      isEmpty: false,
      fieldKey: "field-key",
      previous: {},
      mask: failing(error),
      maskCacheKeyOf: (text: string) => `key of ${text}`,
    },
    tool: { name: "pay-tool" },
    prepared: { kind: "ready", args: {}, guides: ["be kind"] },
    maxResultSize: kilobytes(1),
    callId: "call-7",
  }) as never;

const ANSWER = { kind: "ok", value: "paid by alice", guide: "tell alice" } as const;

describe("#1763: the detection of a tool's answer", () => {
  it.each([
    [
      "a detection that failed",
      new PiiError.DetectionFailed({ message: "no", usage: [SPENT] }),
      [SPENT],
    ],
    ["a detector's model that is down", new Error("503"), []],
  ])("%s: withheld with what it spent, and no guide", async (_, error, usage) => {
    const { closed, reminders } = await closedCallOf(closingOf(error), {
      output: ANSWER,
      isReply: false,
    });

    expect(closed).toMatchObject({ isWithheld: true, isTruncated: false, usage, piiTokens: {} });
    expect(closed.piiMasked).toEqual({ [`key of ${closed.content}`]: closed.content });
    expect(closed.content).toContain("call-7");
    expect(reminders).toEqual({ data: { origin: "tool:pay-tool", status: "ok" } });
    expect(JSON.stringify([closed, reminders])).not.toContain("alice");
  });

  it.each([
    ["a cancel", new ExecutionCancelledError({ message: "cancelled" })],
    ["a hold", new HeldStepError(HoldReason.ModelSnapshotMismatch, "held")],
    ["a block rule's refusal", new PiiError.Refused({ piiKind: "card", refusal: "", usage: [] })],
  ])("%s ends the step as before", async (_, error) => {
    await expect(readAnswer(failing(error))).rejects.toBe(error);
  });

  /** A detection during which the call's signal is aborted with `reason`. */
  const abortedWith = (reason: Error): Promise<unknown> => {
    const frame = testFrame();
    const execution = { ...frame.execution, signal: AbortSignal.abort(reason) };
    return runInFrame({ ...frame, execution }, () => readAnswer(failing(new Error("aborted"))));
  };

  it("the tool's own timeout, passed while its answer was read: withheld, for the tool has run", async () => {
    const reason = new ToolTimeoutError({ timeout: seconds(1) });
    await expect(abortedWith(reason)).rejects.toBeInstanceOf(AnswerUnreadError);
  });

  it("a detection that an ending execution cut off: the step ends", async () => {
    const reason = new ExecutionCancelledError({ message: "cancelled" });
    await expect(abortedWith(reason)).rejects.not.toBeInstanceOf(AnswerUnreadError);
  });

  it("an interceptor's reply, whose tool never ran, fails the step with the detector's own error", async () => {
    const error = new PiiError.DetectionFailed({ message: "no", usage: [] });
    await expect(
      closedCallOf(closingOf(error), { output: { kind: "ok", value: "alice" }, isReply: true }),
    ).rejects.toBe(error);
  });

  it("its error quotes nothing in its own text, and gives what the detection answered when it did", async () => {
    await expect(readAnswer(failing(new Error("cannot read alice")))).rejects.toThrow(
      new AnswerUnreadError([], undefined).message,
    );
    await expect(readAnswer(() => Promise.resolve("masked"))).resolves.toBe("masked");
  });

  it("the stored call says that the tool ran, for whoever counts repeats", () => {
    const task = { callId: "call-7", tool: "pay-tool" } as never;
    expect(storedCallOf(task, "withheld", { isAnswerWithheld: true })).toMatchObject({
      isAnswerWithheld: true,
    });
    expect(storedCallOf(task, "paid", {})).not.toHaveProperty("isAnswerWithheld");
  });

  const ready = { callId: "call-7", prepared: { kind: "ready" } } as never;
  const paidCall: GuardedCall = {
    closed: { content: "paid", piiTokens: {}, piiMasked: {}, usage: [SPENT], isTruncated: false },
    step: { nodeId: "pay-tool" },
    output: ANSWER,
    files: { sources: [], digests: [], count: 1, bytes: 1 },
    transcripts: { key: "alice" },
    tokens: { "<a>": "alice" },
  } as never;
  const tool = { name: "pay-tool" };

  it("an answer no record can be made of is withheld and recorded so, with its spend and nothing of its files", async () => {
    const save = vi.fn(() => Promise.resolve());
    const recordOf = (call: GuardedCall): never => {
      if (call.output === ANSWER) throw new TypeError("alice cannot be cloned");
      return { recorded: call.output } as never;
    };

    const { ended, record } = await savedOrWithheld({}, tool, ready, paidCall, { recordOf, save });

    expect(record).toEqual({ recorded: { kind: "ok", value: ANSWER_WITHHELD } });
    expect(ended.closed).toMatchObject({ isWithheld: true, usage: [SPENT] });
    expect(ended.closed.content).toContain("(reason: processing)");
    expect(Object.keys(ended).sort()).toEqual(["closed", "output", "reminders", "step"]);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    ["refused", { refusal: new Error("no") }, 0],
    ["withheld", { isWithheld: true }, 0],
    ["cleared", {}, 1],
  ])("the files of a %s call are saved only when it is cleared", async (_, how, times) => {
    const save = vi.fn(() => Promise.resolve());
    const call = { ...paidCall, closed: { ...paidCall.closed, ...how } } as GuardedCall;

    await savedOrWithheld({}, tool, ready, call, { recordOf: () => ({}) as never, save });

    expect(save).toHaveBeenCalledTimes(times);
  });

  it("a call whose tool never ran fails with what its record threw", async () => {
    const error = new TypeError("no record");
    const replied = { callId: "call-7", prepared: { kind: "replied" } } as never;
    const recordOf = (): never => {
      throw error;
    };
    const save = () => Promise.resolve();

    await expect(savedOrWithheld({}, tool, replied, paidCall, { recordOf, save })).rejects.toBe(
      error,
    );
  });

  it("a store call of unknown outcome ends the step, but not one of the file store", async () => {
    const error = new StoreError.CallTimeout({
      store: "LedgerRepository",
      operation: "save",
      source: StoreOutcomeSource.Framework,
      timeout: seconds(15),
    });

    await expect(readAnswer(failing(error))).rejects.toBe(error);
    await expect(
      onAnswer(ToolAnswerWithheldReason.FileStore, failing(error)),
    ).rejects.toBeInstanceOf(AnswerUnreadError);
  });

  it("a file saved for a tree that was erased meanwhile ends the step", async () => {
    const error = erasedWriteOf({ tenantId: "acme", rootExecutionId: "e-1" }, "saveFile");

    await expect(onAnswer(ToolAnswerWithheldReason.FileStore, failing(error))).rejects.toBe(error);
  });

  it("a held file that is deleted before the answer is cleared is never written", async () => {
    const store = new InMemoryFileRepository(new InMemoryDatabase());
    const staged = new StagedFiles();
    const owner = { tenantId: "acme", ownerId: "e-1" };
    const file = (fileId: string) => ({
      ...{ ...owner, fileId, bytes: new Uint8Array([1]), mediaType: "text/plain" },
      ...{ sha256: "a".repeat(64), sizeBytes: bytes(1), createdAt: new Date(0) },
    });
    const over = staged.over(store);
    await over.save(file("kept"));
    await over.save(file("deleted"));

    await over.deleteFile({ ...owner, fileId: "deleted" });
    await staged.save();

    expect(await store.findBytes({ tenantId: "acme", fileId: "kept" })).toBeDefined();
    expect(await store.findBytes({ tenantId: "acme", fileId: "deleted" })).toBeUndefined();
  });

  it("a mesh limit and a timeout behind the output are kept, any other cause goes with the answer", () => {
    const timeout = new ToolTimeoutError({ timeout: seconds(1) });
    const ofCause = (cause: unknown) => withheldOutput({ kind: "error", message: "alice", cause });

    expect(ofCause(timeout)).toEqual({ kind: "error", message: ANSWER_WITHHELD, cause: timeout });
    expect(ofCause(new Error("alice"))).toEqual({ kind: "error", message: ANSWER_WITHHELD });
    expect(withheldOutput({ kind: "refused", reason: "alice" })).toEqual({
      kind: "refused",
      reason: ANSWER_WITHHELD,
    });
  });

  /** The row written for a call with this id. */
  async function rowOf(callId: string): Promise<ExecutionAuditEventRecord | undefined> {
    const rows: ExecutionAuditEventRecord[] = [];
    const events = {
      repository: { save: (row: ExecutionAuditEventRecord) => Promise.resolve(rows.push(row)) },
      clock: new VirtualClock(),
      mask: undefined,
      observer: { masked: () => ({ onToolAnswerWithheld: () => Promise.resolve() }) },
    } as never;
    const step = { nodeId: "paying-agent", visitNumber: 1, idempotencyKey: "e-1:paying-agent:1" };
    const event = {
      tenantId: "acme",
      rootExecutionId: "e-1",
      executionId: "e-1",
      threadId: "alice@example.com",
      ownerId: "alice@example.com",
      step: { ...step, input: "alice@example.com" },
    } as never;
    const lease = { scopeKey: "acme:e-1", token: 1, holderInstanceId: "i-1" };
    await recordToolAnswerWithheld(
      events,
      { event, tool: "pay-tool", callId, reason: ToolAnswerWithheldReason.Files },
      lease,
    );
    return rows[0];
  }

  it("its row, which no detector masks, holds ids and names only: no thread, no owner, no input", async () => {
    const row = await rowOf("toolu_01A-b.c:0");

    expect(Object.keys(row ?? {}).sort()).toEqual(
      [
        ...["callHash", "executionId", "holderInstanceId", "kind", "occurredAt", "reason"],
        ...["rootExecutionId", "scopeKey", "step", "tenantId", "token", "tool"],
      ].sort(),
    );
    expect(row).toMatchObject({
      callHash: createHash("sha256").update("e-1:paying-agent:1\0toolu_01A-b.c:0").digest("hex"),
      reason: "files",
      step: { nodeId: "paying-agent", visitNumber: 1, idempotencyKey: "e-1:paying-agent:1" },
    });
    expect(JSON.stringify(row)).not.toContain("alice");
  });

  it.each(["alice@example.com", "Alice Payer", "+972501234567", ""])(
    "a provider's call id is kept as a hash only: %j",
    async (callId) => {
      const row = await rowOf(callId);
      expect(row).toMatchObject({ callHash: expect.stringMatching(/^[0-9a-f]{64}$/u) as unknown });
      if (callId !== "") expect(JSON.stringify(row)).not.toContain(callId);
    },
  );
});
