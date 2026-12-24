/**
 * #1477 — what a shadow replay reads of a kept execution, part by part: the cassette and its tripwire, the calls of a
 * record's tree, the kept answers of its pauses, the records it takes and skips, the thread's earlier turns, both sides
 * and the verdict.
 */
import { describe, expect, it } from "vitest";
import { ShadowCassette, type ShadowCall } from "../../../src/eval/shadow/shadow-cassette.js";
import { ShadowTripwire } from "../../../src/eval/shadow/shadow-tripwire.js";
import { ShadowBoundaryError } from "../../../src/eval/shadow/shadow-boundary-error.js";
import { MCP_SEPARATOR, shadowCallsOf } from "../../../src/eval/shadow/shadow-calls.js";
import { KeptPauses } from "../../../src/eval/shadow/shadow-pauses.js";
import { byStart, selectRecords } from "../../../src/eval/shadow/shadow-select.js";
import { pastTurnsOf } from "../../../src/eval/shadow/shadow-history.js";
import { ShadowBoundary } from "../../../src/eval/shadow/shadow-kinds.js";
import { ExecutionHistoryStatus } from "../../../src/infrastructure/execution-history-types.js";
import { PauseResolution } from "../../../src/infrastructure/pause-record.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { ToolCallStatus } from "../../../src/flow/runtime/tool-calls.js";
import { RagScope } from "../../../src/rag/index.js";
import { RagCallMode } from "../../../src/flow/runtime/rag-calls.js";
import {
  ComponentKind,
  bareRecordOf,
  type OutdatedValueRecord,
  type ScopeValueRecord,
} from "../../../src/flow/runtime/records.js";
import type { ErrorRecord } from "../../../src/core/error-record.js";
import type { PauseAnswerRecord } from "../../../src/flow/runtime/execution-record.js";
import type { ExecutionStepRecord } from "../../../src/flow/runtime/step-records.js";
import type { ChildExecutionRecord } from "../../../src/flow/runtime/child-records.js";
import { historyRecordOf, toolCallOf } from "../fixtures/history-records.js";
import { asFixture } from "../../helpers/as-fixture.js";

const tool = (name: string, input: unknown, value: unknown): ShadowCall => ({
  boundary: ShadowBoundary.Tool,
  name,
  input,
  hasInput: true,
  answer: { kind: "returns", value },
});

describe("the cassette", () => {
  it("answers each call in the order kept, by its boundary, name and canonical input", () => {
    const cassette = new ShadowCassette(
      [
        tool("lookup-tool", { a: 1, b: 2 }, "first"),
        tool("lookup-tool", { b: 2, a: 1 }, "second"),
        tool("lookup-tool", { a: 9 }, "other"),
      ],
      new ShadowTripwire(),
    );

    expect(cassette.take(ShadowBoundary.Tool, "lookup-tool", { b: 2, a: 1 })).toEqual({
      kind: "returns",
      value: "first",
    });
    expect(cassette.take(ShadowBoundary.Tool, "lookup-tool", { a: 1, b: 2 })).toEqual({
      kind: "returns",
      value: "second",
    });
    expect(cassette.take(ShadowBoundary.Tool, "lookup-tool", { a: 9 })).toMatchObject({
      value: "other",
    });
    expect(cassette.served).toBe(3);
  });

  it("answers a call whose arguments were not kept by its name alone, after an exact one", () => {
    const action = (value: string): ShadowCall => ({
      boundary: ShadowBoundary.Action,
      name: "audit-action",
      hasInput: false,
      answer: { kind: "returns", value },
    });
    const cassette = new ShadowCassette(
      [action("any"), { ...action("exact"), input: { x: 1 }, hasInput: true }],
      new ShadowTripwire(),
    );

    expect(cassette.take(ShadowBoundary.Action, "audit-action", { x: 1 })).toMatchObject({
      value: "exact",
    });
    expect(cassette.take(ShadowBoundary.Action, "audit-action", { x: 1 })).toMatchObject({
      value: "any",
    });
    // each action's answers are its own, by name and boundary
    const two = new ShadowCassette(
      [
        action("audit"),
        { ...action("ticket"), name: "ticket-action" },
        { ...action("tool"), boundary: ShadowBoundary.Tool },
      ],
      new ShadowTripwire(),
    );
    expect(two.take(ShadowBoundary.Action, "ticket-action", {})).toMatchObject({ value: "ticket" });
    expect(two.take(ShadowBoundary.Action, "audit-action", {})).toMatchObject({ value: "audit" });
    expect(two.take(ShadowBoundary.Tool, "audit-action", {})).toMatchObject({ value: "tool" });
  });

  it("misses a call never kept, on another boundary or once used up: the tripwire hears it before it throws", () => {
    let trips = 0;
    const tripwire = new ShadowTripwire(() => {
      trips += 1;
    });
    const cassette = new ShadowCassette([tool("lookup-tool", { a: 1 }, "x")], tripwire);

    expect(() => cassette.take(ShadowBoundary.Mcp, "lookup-tool", { a: 1 })).toThrow(
      ShadowBoundaryError,
    );
    expect(tripwire.first).toEqual({ boundary: ShadowBoundary.Mcp, name: "lookup-tool" });
    cassette.take(ShadowBoundary.Tool, "lookup-tool", { a: 1 });
    expect(() => cassette.take(ShadowBoundary.Tool, "lookup-tool", { a: 1 })).toThrow(
      "eval.cassette-miss: tool lookup-tool is outside the replay's frozen world",
    );
    expect(tripwire.first).toEqual({ boundary: ShadowBoundary.Mcp, name: "lookup-tool" });
    expect(trips).toBe(1);
    expect(cassette.served).toBe(1);
  });

  it("names a network leak eval.network-blocked and any other eval.cassette-miss", () => {
    const network = new ShadowBoundaryError({
      miss: { boundary: ShadowBoundary.Network, name: "fetch" },
    });
    const rag = new ShadowBoundaryError({
      miss: { boundary: ShadowBoundary.Rag, name: "docs-rag" },
    });

    expect([network.code, network.name, network.message]).toEqual([
      "eval.network-blocked",
      "ShadowBoundaryError",
      "eval.network-blocked: network fetch is outside the replay's frozen world",
    ]);
    expect([rag.code, rag.miss]).toEqual([
      "eval.cassette-miss",
      { boundary: ShadowBoundary.Rag, name: "docs-rag" },
    ]);
    expect(new ShadowTripwire().first).toBeUndefined();
  });
});

const step = (name: string, kind: ComponentKind, visit = 1, error?: string): ExecutionStepRecord =>
  asFixture<ExecutionStepRecord>({
    step: { component: bareRecordOf(name, kind), nodeId: name, visitNumber: visit },
    ...(error === undefined ? {} : { error: { code: error } }),
  });

describe("the calls of a kept execution", () => {
  it("are its tools' answers — a failure by its code, a refusal by its reason, a call that never ran left out", () => {
    const failed = {
      ...toolCallOf("pay-tool", { n: 1 }, ToolCallStatus.Failed),
      error: asFixture<ErrorRecord>({ code: "tool.x" }),
    };
    const refused = {
      ...toolCallOf("pay-tool", { n: 2 }, ToolCallStatus.Refused),
      error: asFixture<ErrorRecord>({ code: "tool.refused", message: "not today" }),
    };
    const calls = shadowCallsOf(
      historyRecordOf("e1", {
        toolCalls: [
          toolCallOf("lookup-tool", { id: "7" }),
          failed,
          refused,
          toolCallOf("pay-tool", { n: 3 }, ToolCallStatus.TimedOut),
          toolCallOf("pay-tool", { n: 4 }, ToolCallStatus.Refused),
          ...[ToolCallStatus.InvalidArguments, ToolCallStatus.Declined, ToolCallStatus.Replied].map(
            (status) => toolCallOf("never-tool", {}, status),
          ),
          ...[ToolCallStatus.Blocked, ToolCallStatus.UnknownTool].map((status) =>
            toolCallOf("never-tool", {}, status),
          ),
          toolCallOf(`board${MCP_SEPARATOR}lookup`, { q: "x" }),
        ],
      }),
    );

    expect(calls).toEqual([
      tool("lookup-tool", { id: "7" }, { status: "done" }),
      { ...tool("pay-tool", { n: 1 }, null), answer: { kind: "fails", code: "tool.x" } },
      { ...tool("pay-tool", { n: 2 }, null), answer: { kind: "refuses", reason: "not today" } },
      { ...tool("pay-tool", { n: 3 }, null), answer: { kind: "fails", code: "timed-out" } },
      { ...tool("pay-tool", { n: 4 }, null), answer: { kind: "refuses", reason: "" } },
      { ...tool("board__lookup", { q: "x" }, { status: "done" }), boundary: ShadowBoundary.Mcp },
    ]);
  });

  it("are its knowledge bases' searches, its children's calls and its own actions' results", () => {
    const retrieval = {
      rag: "docs-rag",
      query: "q",
      results: [{ text: "t", source: "s" }],
      mode: RagCallMode.Context,
      agent: "a",
      turnIndex: 0,
      search: { topK: 3, scope: RagScope.Shared },
    };
    const child = asFixture<ChildExecutionRecord>({
      toolCalls: [toolCallOf("child-tool", { c: 1 })],
      retrievals: [],
      children: [
        asFixture<ChildExecutionRecord>({ toolCalls: [], retrievals: [retrieval], children: [] }),
      ],
    });
    const calls = shadowCallsOf(
      historyRecordOf("e1", {
        // the last one says nothing of what it asked (0.1.3): it answers no search
        retrievals: [retrieval, { ...retrieval, search: undefined }],
        children: [child],
        steps: [
          step("open-action", ComponentKind.Action, 1),
          step("desk-agent", ComponentKind.Agent),
          step("open-action", ComponentKind.Action, 2),
          step("void-action", ComponentKind.Action),
          step("broken-action", ComponentKind.Action, 1, "action.failed"),
        ],
        scope: [
          asFixture<ScopeValueRecord>({
            valueId: "open-action:1/TicketDto",
            value: { ticket: "T-1" },
          }),
        ],
        outdatedValues: [
          asFixture<OutdatedValueRecord>({
            valueId: "open-action:2/TicketDto",
            value: { ticket: "T-2" },
          }),
        ],
      }),
    );

    const rag = {
      boundary: ShadowBoundary.Rag,
      name: "docs-rag",
      input: "q",
      options: { topK: 3, scope: "shared" },
      hasInput: true,
      answer: { kind: "returns", value: { results: retrieval.results } },
    };
    const action = (name: string, answer: ShadowCall["answer"]) => ({
      boundary: ShadowBoundary.Action,
      name,
      hasInput: false,
      answer,
    });
    expect(calls).toEqual([
      rag,
      tool("child-tool", { c: 1 }, { status: "done" }),
      rag,
      action("open-action", { kind: "returns", value: { ticket: "T-1" } }),
      action("open-action", { kind: "returns", value: { ticket: "T-2" } }),
      action("void-action", { kind: "returns", value: undefined }),
      action("broken-action", { kind: "fails", code: "action.failed" }),
    ]);
  });
});

const pause = (target: string, extra: Partial<PauseAnswerRecord> = {}): PauseAnswerRecord =>
  asFixture<PauseAnswerRecord>({
    target,
    resolution: PauseResolution.Replied,
    decision: { approved: true },
    respondent: PauseRespondent.Owner,
    actor: { id: "owner-1" },
    ...extra,
  });

describe("the kept answers of the pauses", () => {
  it("are those the run took, by target in the order asked; a delegate's carries who answered", () => {
    const kept = new KeptPauses([
      pause("approval", { decision: { n: 1 } }),
      pause("approval", { resolution: PauseResolution.Decided, decision: { n: 2 } }),
      pause("approval", { resolution: PauseResolution.DecidedOnPoll, decision: { n: 3 } }),
      pause("approval", { resolution: PauseResolution.DecidedOnExpiry, decision: { n: 4 } }),
      pause("approval", { resolution: PauseResolution.Withdrawn }),
      pause("approval", { resolution: PauseResolution.Expired }),
      pause("approval", { decision: undefined }),
      pause("approval", { isTaken: false }),
      pause("task", { respondent: PauseRespondent.Delegate, actor: { id: "manager-1" } }),
      pause("task", { respondent: PauseRespondent.Delegate, actor: undefined }),
    ]);

    expect([1, 2, 3, 4].map(() => kept.take("approval"))).toEqual([
      { decision: { n: 1 } },
      { decision: { n: 2 } },
      { decision: { n: 3 } },
      { decision: { n: 4 } },
    ]);
    expect(kept.take("approval")).toBeUndefined();
    expect(kept.untaken()).toBe("task");
    expect(kept.take("task")).toEqual({ decision: { approved: true }, actor: { id: "manager-1" } });
    expect(kept.take("task")).toEqual({
      decision: { approved: true },
      actor: { id: "shadow-replay" },
    });
    expect(kept.untaken()).toBeUndefined();
    expect(kept.take("unknown")).toBeUndefined();
  });
});

const at = (executionId: string, startedAt: string, extra = {}) =>
  historyRecordOf(executionId, { startedAt, ...extra });

describe("the records a replay takes", () => {
  const starts = new Set(["desk-workflow-start"]);
  const records = [
    at("e3", "2026-01-05T09:03:00.000Z"),
    at("e1", "2026-01-05T09:01:00.000Z"),
    at("e0", "2026-01-05T09:01:00.000Z"),
    at("c1", "2026-01-05T09:00:00.000Z", { payloadCompacted: true }),
    at("c2", "2026-01-05T09:00:00.000Z", { checkpointUnreadable: true }),
    at("r1", "2026-01-05T09:00:00.000Z", { status: ExecutionHistoryStatus.Running }),
    at("s1", "2026-01-05T09:00:00.000Z", { status: ExecutionHistoryStatus.Stopped }),
    at("s2", "2026-01-05T09:00:00.000Z", { status: ExecutionHistoryStatus.Cancelled }),
    at("u1", "2026-01-05T09:00:00.000Z", {
      start: bareRecordOf("gone-workflow-start", ComponentKind.WorkflowStart),
    }),
  ];

  it("are the oldest first, ties by id, up to the limit; the rest counted by why they were skipped", () => {
    const all = selectRecords(records, { starts, limit: 100, sample: 1 });
    const two = selectRecords(records, { starts, limit: 2, sample: 1 });

    expect(all.selected.map((record) => record.executionId)).toEqual(["e0", "e1", "e3"]);
    expect(all.skipped).toEqual({ compacted: 2, running: 1, unknownStart: 1, interrupted: 2 });
    expect(two.selected.map((record) => record.executionId)).toEqual(["e0", "e1"]);
    expect(two.skipped).toEqual(all.skipped);
    const [first, second] = [
      at("b", "2026-01-05T09:00:00.000Z"),
      at("a", "2026-01-05T09:00:00.000Z"),
    ];
    expect([byStart(first, second) > 0, byStart(second, first) < 0, byStart(first, first)]).toEqual(
      [true, true, 0],
    );
  });

  it("are a sample by the id's digest: none at 0, all at 1, the same ones each time", () => {
    const many = Array.from({ length: 200 }, (_none, index) =>
      at(`s-${String(index)}`, "2026-01-05T09:00:00.000Z"),
    );
    const pick = (sample: number) =>
      selectRecords(many, { starts, limit: 1000, sample }).selected.length;

    expect([pick(0), pick(1)]).toEqual([0, 200]);
    expect(pick(0.5)).toBeGreaterThan(60);
    expect(pick(0.5)).toBeLessThan(140);
    expect(pick(0.5)).toBe(pick(0.5));
    expect(pick(0.25)).toBeLessThan(pick(0.5));
  });
});

describe("the thread's earlier turns", () => {
  it("are the finished turns of the same tenant and thread before the record, oldest first", () => {
    const record = at("e5", "2026-01-05T09:05:00.000Z");
    const turns = pastTurnsOf(record, [
      at("e4", "2026-01-05T09:04:00.000Z"),
      at("e2", "2026-01-05T09:02:00.000Z"),
      at("e1", "2026-01-05T09:05:00.000Z"),
      at("e9", "2026-01-05T09:05:00.000Z"),
      record,
      at("e6", "2026-01-05T09:06:00.000Z"),
      at("t1", "2026-01-05T09:01:00.000Z", { tenantId: "other" }),
      at("t2", "2026-01-05T09:01:00.000Z", { threadId: "thread-2" }),
      at("f1", "2026-01-05T09:01:00.000Z", { status: ExecutionHistoryStatus.Failed }),
      at("f2", "2026-01-05T09:01:00.000Z", { finish: undefined }),
      at("f3", "2026-01-05T09:01:00.000Z", { payloadCompacted: true }),
    ]);

    expect(turns.map((turn) => turn.executionId)).toEqual(["e2", "e4", "e1"]);
  });
});
