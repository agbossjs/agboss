/**
 * #934: what a store outside the core hands over — a pause's JSON as it parsed it — is read by the
 * core's `pauseRecordOfJson`, the answer it embeds too: the stores rely on that one call (the SQLite
 * pause row reads through it too, so its tests catch a removal as well, but this one names it). Also
 * the answer-log entry and the kept history record a store parsed. The rows are 0.1.1's.
 */
import { pauseKeyOf } from "../../src/infrastructure/pause-record.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { describe, expect, it } from "vitest";
import { PauseRespondent } from "../../src/index.js";
import {
  executionHistoryRecordOfJson,
  pauseAnswerRecordOfValue,
  pauseRecordOfJson,
} from "../../src/stores/index.js";
import { answerLogEntry, historyRecord, historyRecordWith } from "./sqlite/stored-rows.fixtures.js";

const PAUSE = {
  pauseId: "p1",
  tenantId: "default",
  threadId: "t-1",
  rootExecutionId: "run-1",
  executionId: "run-1",
  workflow: "desk-workflow",
  stepKey: "run-1:s:1",
  nodeId: "clerk-agent",
  visitNumber: 1,
  copyNumber: 1,
  kind: "approval",
  step: "clerk-agent",
  target: "refund-tool-approval",
  channel: "refund-approval-channel",
  respondent: "delegate",
  input: { orderId: "7" },
  toolCall: { callId: "call-1", tool: "refund", summary: "refund 7" },
  status: "resolved",
  isSent: true,
  askedAt: "2026-01-05T09:00:00.000Z",
  firstAskedAt: "2026-01-05T09:00:00.000Z",
  escalationLimits: {},
  resolution: "replied",
  resolvedAt: "2026-01-05T09:05:00.000Z",
  trail: [{ action: "opened", at: "2026-01-05T09:00:00.000Z", target: "refund-approval-channel" }],
  answer: { decision: { approved: true }, actor: { id: "manager-17", orgId: "holding-hq" } },
};

describe("a store's parsed JSON is read through the core", () => {
  it("a pause: its respondent is who may answer, the answer's actor is who answered", () => {
    expect(pauseRecordOfJson(PAUSE)).toMatchObject({
      respondent: PauseRespondent.Delegate,
      answer: { decision: { approved: true }, actor: { id: "manager-17", orgId: "holding-hq" } },
    });
  });

  it("#1492: the poll's refused candidates are read as kept — a few short ids up to 64 of up to 256 characters; more, an empty or a longer id is refused", () => {
    const of = (ids: unknown) => () => pauseRecordOfJson({ ...PAUSE, refusedCandidateIds: ids });

    expect(of(["ab", "candidate-2"])().refusedCandidateIds).toEqual(["ab", "candidate-2"]);
    expect(of(["x".repeat(256)])().refusedCandidateIds).toEqual(["x".repeat(256)]);
    expect(
      of(Array.from({ length: 64 }, (_, at) => `c-${String(at)}`))().refusedCandidateIds,
    ).toHaveLength(64);
    for (const bad of [
      [""],
      ["x".repeat(257)],
      Array.from({ length: 65 }, (_, at) => `c-${String(at)}`),
    ])
      expect(of(bad)).toThrow(StoreError.UnreadableRecord);
  });

  it("#1611: the traceparent of the asking step is read trimmed; none or a broken one is read as none, never refused", () => {
    const valid = `00-${"1".repeat(32)}-${"2".repeat(16)}-01`;

    expect(pauseRecordOfJson({ ...PAUSE, traceparent: ` ${valid} ` }).traceparent).toBe(valid);
    for (const bad of [undefined, "garbage", 5, null, {}]) {
      expect("traceparent" in pauseRecordOfJson({ ...PAUSE, traceparent: bad })).toBe(false);
    }
  });

  it("#1569: the refused candidates are read as stored: 1 to 64 ids of 1 to 256 characters; more, none or longer are refused", () => {
    const refused = (ids: readonly string[]) =>
      pauseRecordOfJson({ ...PAUSE, refusedCandidateIds: ids });
    const longest = "x".repeat(256);
    const most = Array.from({ length: 64 }, (_, at) => `id-${String(at)}`);

    expect(refused(["a"]).refusedCandidateIds).toEqual(["a"]);
    expect(refused([longest]).refusedCandidateIds).toEqual([longest]);
    expect(refused(most).refusedCandidateIds).toEqual(most);
    expect(() => refused([...most, "one-more"])).toThrow(StoreError.UnreadableRecord);
    expect(() => refused([""])).toThrow(StoreError.UnreadableRecord);
    expect(() => refused([`${longest}x`])).toThrow(StoreError.UnreadableRecord);
  });

  it("a question's input is the role's own", () => {
    const stored = {
      ...PAUSE,
      respondent: "owner",
      kind: "external-task",
      input: { topic: "free" },
      toolCall: undefined,
      answer: { decision: 1, actor: { id: "alice" } },
    };

    expect(pauseRecordOfJson(stored)).toMatchObject({
      respondent: PauseRespondent.Owner,
      input: { topic: "free" },
      answer: { actor: { id: "alice" } },
    });
  });

  it("what #935 added is kept: the deadline fields and the first close", () => {
    const closedFirst = { resolution: "replied", resolvedAt: "2026-01-05T09:05:00.000Z" };

    const pause = pauseRecordOfJson({
      ...PAUSE,
      expiresAt: "2026-01-06T00:00:00.000Z",
      expiryBound: "pause",
      closedFirst,
    });

    expect(pause).toMatchObject({
      expiresAt: new Date("2026-01-06T00:00:00.000Z"),
      closedFirst: { resolution: "replied", resolvedAt: new Date("2026-01-05T09:05:00.000Z") },
    });
  });

  it("the limits it was opened under are read as written: the first asking, the cap, the counts", () => {
    const pause = pauseRecordOfJson({
      ...PAUSE,
      firstAskedAt: "2026-01-04T09:00:00.000Z",
      maxExpiresAt: "2026-01-09T09:00:00.000Z",
      escalationLimits: { maxExtensions: 2, maxReassignments: 0 },
    });

    expect(pause).toMatchObject({
      firstAskedAt: new Date("2026-01-04T09:00:00.000Z"),
      maxExpiresAt: new Date("2026-01-09T09:00:00.000Z"),
      escalationLimits: { maxExtensions: 2, maxReassignments: 0 },
    });
    expect(pauseRecordOfJson(PAUSE)).not.toHaveProperty("maxExpiresAt");
  });

  it.each([
    ["a pause with no kind of respondent", { respondent: undefined }, "respondent"],
    ["an approval with no tool call", { toolCall: undefined }, "toolCall"],
    ["a question that names a tool call", { kind: "external-task" }, "toolCall"],
    ["a pause with no chain of custody", { trail: undefined }, "trail"],
    ["a pause with an empty chain of custody", { trail: [] }, "trail"],
    ["an empty list of assignees", { assignees: [] }, "assignees"],
    ["an answer that is a text", { answer: "sk-live-PLANTED" }, "answer"],
    [
      "an answer whose person is an object",
      { answer: { decision: 1, actor: { id: {} } } },
      "answer.actor.id",
    ],
  ])("%s is unreadable: its id and the field", (_name, change, field) => {
    const read = (): unknown => pauseRecordOfJson({ ...PAUSE, ...change });

    expect(read).toThrow(StoreError.UnreadableRecord);
    expect(read).toThrow(new RegExp(`pause ${pauseKeyOf("default", "p1")}.*${field}`));
    expect(read).not.toThrow(/sk-live-PLANTED/);
  });

  it("an answer-log entry and a kept history record are read the same way", () => {
    expect(pauseAnswerRecordOfValue(answerLogEntry)).toMatchObject({
      respondent: PauseRespondent.Delegate,
      actor: { id: "manager-17" },
    });
    expect(executionHistoryRecordOfJson(historyRecord).children[0]?.pauses[0]).toMatchObject({
      respondent: PauseRespondent.Owner,
      actor: { id: "alice" },
    });
  });
});

describe("#1307, P6b: the times of a pause are read as Dates, in the canonical spelling only", () => {
  it("every time of the JSON a store kept is a Date of the very instant, the chain's too", () => {
    const pause = pauseRecordOfJson({
      ...PAUSE,
      status: "pending",
      resolution: undefined,
      resolvedAt: undefined,
      answer: undefined,
      expiresAt: "2026-01-06T00:00:00.123Z",
      remindAt: "2026-01-05T23:00:00.456Z",
      boundAt: "2026-01-06T01:00:00.789Z",
      trail: [
        {
          action: "opened",
          at: "2026-01-05T09:00:00.001Z",
          target: "t",
          expiresAt: "2026-01-06T00:00:00.123Z",
        },
      ],
    });

    for (const at of [
      pause.askedAt,
      pause.firstAskedAt,
      pause.expiresAt,
      pause.remindAt,
      pause.boundAt,
    ])
      expect(at).toBeInstanceOf(Date);
    expect(pause.expiresAt?.getTime()).toBe(Date.parse("2026-01-06T00:00:00.123Z"));
    expect(pause.remindAt?.getTime()).toBe(Date.parse("2026-01-05T23:00:00.456Z"));
    expect(pause.boundAt?.getTime()).toBe(Date.parse("2026-01-06T01:00:00.789Z"));
    expect(pause.trail[0]?.at.getTime()).toBe(Date.parse("2026-01-05T09:00:00.001Z"));
    expect(pause.trail[0]?.expiresAt?.getTime()).toBe(Date.parse("2026-01-06T00:00:00.123Z"));
  });

  it.each([
    "2026-01-05T09:00:00Z",
    "2026-01-05T11:00:00.000+02:00",
    "2026-01-05T09:00:00.000",
    "2026-01-05",
    "+010000-01-01T00:00:00.000Z",
    "tomorrow",
    "",
  ])(
    "a time spelled %j is unreadable in every field of the record, and the value is never echoed",
    (text) => {
      const fields: Record<string, (value: string) => Record<string, unknown>> = {
        askedAt: (value) => ({ askedAt: value }),
        firstAskedAt: (value) => ({ firstAskedAt: value }),
        resolvedAt: (value) => ({ resolvedAt: value }),
        expiresAt: (value) => ({ expiresAt: value }),
        remindAt: (value) => ({ remindAt: value }),
        boundAt: (value) => ({ boundAt: value }),
        maxExpiresAt: (value) => ({ maxExpiresAt: value }),
        "closedFirst.resolvedAt": (value) => ({
          closedFirst: { resolution: "replied", resolvedAt: value },
        }),
        "trail.0.at": (value) => ({ trail: [{ action: "opened", at: value, target: "t" }] }),
        "trail.0.expiresAt": (value) => ({
          trail: [
            { action: "opened", at: "2026-01-05T09:00:00.000Z", target: "t", expiresAt: value },
          ],
        }),
      };

      for (const [field, change] of Object.entries(fields)) {
        const read = (): unknown => pauseRecordOfJson({ ...PAUSE, ...change(text) });

        expect(read, field).toThrow(StoreError.UnreadableRecord);
        expect(read, field).toThrow(new RegExp(field.replace(".", "\\.")));
        if (text.length > 3) expect(read, field).not.toThrow(text);
      }
    },
  );

  it("an answer-log entry's times are Dates and read in the canonical spelling only", () => {
    const entry = pauseAnswerRecordOfValue({
      ...answerLogEntry,
      askedAt: "2026-01-05T09:00:00.250Z",
      resolvedAt: "2026-01-05T09:05:00.500Z",
      trail: [{ action: "opened", at: "2026-01-05T09:00:00.250Z", target: "t" }],
    });

    expect(entry.askedAt.getTime()).toBe(Date.parse("2026-01-05T09:00:00.250Z"));
    expect(entry.resolvedAt?.getTime()).toBe(Date.parse("2026-01-05T09:05:00.500Z"));
    expect(entry.trail[0]?.at).toBeInstanceOf(Date);
    for (const change of [
      { askedAt: "2026-01-05T09:00:00Z" },
      { resolvedAt: "2026-01-05T11:05:00.000+02:00" },
      { trail: [{ action: "opened", at: "2026-01-05 09:00:00.000Z", target: "t" }] },
    ])
      expect(() => pauseAnswerRecordOfValue({ ...answerLogEntry, ...change })).toThrow(
        StoreError.UnreadableRecord,
      );
  });
});

describe("0.1.0 is refused, never defaulted", () => {
  const refused = (read: () => unknown, field: string): void => {
    let error: unknown;
    try {
      read();
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(StoreError.UnreadableRecord);
    if (!(error instanceof Error)) throw new TypeError("nothing was thrown");
    expect(error.message).toContain(field);
  };

  it.each([
    [
      "answeredBy as the kind, no respondent",
      { respondent: undefined, answeredBy: "channel" },
      "respondent",
    ],
    ["answeredBy beside the respondent", { answeredBy: "channel" }, "answeredBy"],
    ["0.1.0's ask", { ask: { topic: "free" } }, "ask"],
    ["0.1.0's one assignee", { assignee: "deputy-3" }, "assignee"],
    [
      "0.1.0's answer.answeredBy",
      { answer: { decision: 1, answeredBy: "manager-17" } },
      "answer.answeredBy",
    ],
    ["0.1.0's answer.byChannel", { answer: { decision: 1, byChannel: true } }, "answer.byChannel"],
    ["no copyNumber", { copyNumber: undefined }, "copyNumber"],
    ["no askedAt", { askedAt: undefined }, "askedAt"],
    // a record this version did not write has no limits to hold: unreadable, never "no limit" (Q-D)
    ["no firstAskedAt", { firstAskedAt: undefined }, "firstAskedAt"],
    ["a cap with no milliseconds", { maxExpiresAt: "2026-01-05T20:00:00Z" }, "maxExpiresAt"],
    ["a cap with an offset", { maxExpiresAt: "2026-01-05T22:00:00.000+02:00" }, "maxExpiresAt"],
    ["a cap that is no date", { maxExpiresAt: "tomorrow" }, "maxExpiresAt"],
    [
      "a first asking with an offset",
      { firstAskedAt: "2026-01-05T09:00:00.000+00:00" },
      "firstAskedAt",
    ],
    ["a cap that is null, not absent", { maxExpiresAt: null }, "maxExpiresAt"],
    ["no escalationLimits", { escalationLimits: undefined }, "escalationLimits"],
    ["a count that is not a number", { escalationLimits: { maxExtensions: "2" } }, "maxExtensions"],
    ["a limit it does not know", { escalationLimits: { maxTotalTimeout: 5 } }, "escalationLimits"],
    [
      "an answer with 0.1.0's respondent",
      { answer: { decision: 1, respondent: "manager-17" } },
      "answer.respondent",
    ],
  ])("a pause with %s", (_name, change, field) => {
    refused(() => pauseRecordOfJson({ ...PAUSE, ...change }), field);
  });

  it("a log entry or a kept history record with 0.1.0's responder is refused, the field named (#1307d)", () => {
    refused(
      () => pauseAnswerRecordOfValue({ ...answerLogEntry, responder: "manager-17" }),
      "responder",
    );
    const kept = historyRecordWith((tree) => {
      const [entry] = tree.children[0]?.pauses ?? [];
      Object.assign(entry ?? {}, { responder: "alice" });
    });
    refused(() => executionHistoryRecordOfJson(kept), "responder");
  });

  it("a log entry with 0.1.0's answeredBy as the kind and no respondent", () => {
    refused(
      () =>
        pauseAnswerRecordOfValue({
          ...answerLogEntry,
          respondent: undefined,
          answeredBy: "channel",
          responder: "manager-17",
        }),
      "respondent",
    );
  });
});

describe("#1492: the poll fields of a stored pause", () => {
  const text = (at: Date): string => at.toISOString();
  const stored = (extra: Record<string, unknown>): unknown => ({ ...PAUSE, ...extra });

  it("read back as the record has them: the instants as Dates, the counts as numbers, the token as text", () => {
    const read = pauseRecordOfJson(
      stored({
        nextPollAt: text(new Date("2026-01-05T11:05:00.000Z")),
        pollClaimedUntil: text(new Date("2026-01-05T11:06:00.000Z")),
        pollClaimToken: "token-1",
        pollAttempts: 3,
        pollConsecutiveFailures: 2,
        lastPolledAt: text(new Date("2026-01-05T11:04:00.000Z")),
      }),
    );

    expect(read).toMatchObject({
      nextPollAt: new Date("2026-01-05T11:05:00.000Z"),
      pollClaimedUntil: new Date("2026-01-05T11:06:00.000Z"),
      pollClaimToken: "token-1",
      pollAttempts: 3,
      pollConsecutiveFailures: 2,
      lastPolledAt: new Date("2026-01-05T11:04:00.000Z"),
    });
  });

  it("a pause with none of them reads with none", () => {
    const read = pauseRecordOfJson(stored({}));

    expect(read).not.toHaveProperty("nextPollAt");
    expect(read).not.toHaveProperty("pollClaimToken");
  });

  it.each([
    ["a negative attempt count", { pollAttempts: -1 }],
    ["a fractional attempt count", { pollAttempts: 1.5 }],
    ["a negative failure count", { pollConsecutiveFailures: -1 }],
    ["a claim token that is no text", { pollClaimToken: 5 }],
    ["a next poll that is no instant", { nextPollAt: "tomorrow" }],
    ["a claim until that is no instant", { pollClaimedUntil: 12 }],
    ["a last poll that is not a canonical instant", { lastPolledAt: "2026-01-05 11:04" }],
  ])("%s is refused as an unreadable record", (_name, extra) => {
    expect(() => pauseRecordOfJson(stored(extra))).toThrow(StoreError.UnreadableRecord);
  });
});
