/**
 * #1586 — the calls a kept record holds of its actions and its A2A agents, as the shadow cassette is made of them: an
 * action's visit by its arguments and its output or the code of its failure, an A2A call by `<agent>.<operation>`; a record
 * that kept action calls (even none) is no longer read through its scope; a child's calls are the tree's.
 */
import { describe, expect, it } from "vitest";
import { shadowCallsOf } from "../../../src/eval/shadow/shadow-calls.js";
import { ShadowBoundary } from "../../../src/eval/shadow/shadow-kinds.js";
import { ActionCallStatus, type ActionCallRecord } from "../../../src/flow/runtime/action-calls.js";
import {
  A2ACallOperation,
  A2ACallStatus,
  type A2ACallRecord,
} from "../../../src/flow/runtime/a2a-calls.js";
import {
  bareRecordOf,
  ComponentKind,
  type ScopeValueRecord,
} from "../../../src/flow/runtime/records.js";
import type { ChildExecutionRecord } from "../../../src/flow/runtime/child-records.js";
import type { ErrorRecord } from "../../../src/core/error-record.js";
import type { ExecutionStepRecord } from "../../../src/flow/runtime/step-records.js";
import { historyRecordOf } from "../fixtures/history-records.js";
import { asFixture } from "../../helpers/as-fixture.js";

const STEP = {
  nodeId: "n",
  visitNumber: 1,
  idempotencyKey: "e1:n:1",
  callId: undefined,
  itemIndex: undefined,
  copyNumber: 1,
  toolLoopIteration: undefined,
  validationAttempts: 0,
};
const TIMES = { startedAt: "2026-12-17T10:00:00.000Z", endedAt: "2026-12-17T10:00:01.000Z" };

const actionCall = (
  name: string,
  status: ActionCallStatus,
  more: Partial<ActionCallRecord> = {},
): ActionCallRecord => ({
  step: { ...STEP, component: bareRecordOf(name, ComponentKind.Action) },
  input: { read: name },
  status,
  ...TIMES,
  ...more,
});

const a2aCall = (
  operation: A2ACallOperation,
  status: A2ACallStatus,
  more: Partial<A2ACallRecord> = {},
): A2ACallRecord => ({
  step: { ...STEP, component: bareRecordOf("router", ComponentKind.Router) },
  agent: "depot-agent",
  operation,
  input: { q: operation },
  status,
  ...TIMES,
  ...more,
});

const error = (code: string): ErrorRecord => asFixture<ErrorRecord>({ code });

describe("#1586: the cassette's calls of a kept record's actions and A2A calls", () => {
  it("an action's visit: the output it gave, or the code it failed with, or its status when no error was kept", () => {
    const calls = shadowCallsOf(
      historyRecordOf("e1", {
        actionCalls: [
          actionCall("ok-action", ActionCallStatus.Succeeded, { output: { done: 1 } }),
          actionCall("void-action", ActionCallStatus.Succeeded),
          actionCall("bad-action", ActionCallStatus.Failed, { error: error("step.action") }),
          actionCall("slow-action", ActionCallStatus.TimedOut),
        ],
      }),
    );

    const action = (name: string, answer: unknown) => ({
      boundary: ShadowBoundary.Action,
      name,
      input: { read: name },
      hasInput: true,
      answer,
    });
    expect(calls).toStrictEqual([
      action("ok-action", { kind: "returns", value: { done: 1 } }),
      action("void-action", { kind: "returns", value: undefined }),
      action("bad-action", { kind: "fails", code: "step.action" }),
      action("slow-action", { kind: "fails", code: "timed-out" }),
    ]);
  });

  it("a call to an A2A agent, by agent and operation: its output, or the code it failed with, or its status", () => {
    const calls = shadowCallsOf(
      historyRecordOf("e1", {
        actionCalls: [],
        a2aCalls: [
          a2aCall(A2ACallOperation.Execute, A2ACallStatus.Succeeded, { output: { text: "ok" } }),
          a2aCall(A2ACallOperation.GetTask, A2ACallStatus.Failed, { error: error("a2a.failed") }),
          a2aCall(A2ACallOperation.Cancel, A2ACallStatus.Failed),
        ],
      }),
    );

    const a2a = (operation: string, answer: unknown) => ({
      boundary: ShadowBoundary.A2A,
      name: `depot-agent.${operation}`,
      input: { q: operation },
      hasInput: true,
      answer,
    });
    expect(calls).toStrictEqual([
      a2a("execute", { kind: "returns", value: { text: "ok" } }),
      a2a("getTask", { kind: "fails", code: "a2a.failed" }),
      a2a("cancel", { kind: "fails", code: "failed" }),
    ]);
  });

  it("a record that kept its action calls, even none, is not read through its scope and steps again", () => {
    const step = asFixture<ExecutionStepRecord>({
      step: { component: bareRecordOf("scoped-action", ComponentKind.Action), nodeId: "scoped" },
    });
    const scoped = {
      steps: [step],
      scope: [asFixture<ScopeValueRecord>({ valueId: "scoped:0/TicketDto", value: { t: 1 } })],
    };

    expect(shadowCallsOf(historyRecordOf("e1", { ...scoped, actionCalls: [] }))).toStrictEqual([]);
    expect(shadowCallsOf(historyRecordOf("e1", scoped))).toHaveLength(1);
  });

  it("a child's calls are the tree's, the record's own first, then each child's", () => {
    const child = asFixture<ChildExecutionRecord>({
      toolCalls: [],
      retrievals: [],
      actionCalls: [actionCall("child-action", ActionCallStatus.Succeeded, { output: 1 })],
      a2aCalls: [a2aCall(A2ACallOperation.AgentCard, A2ACallStatus.Succeeded, { output: {} })],
      children: [],
    });

    const calls = shadowCallsOf(
      historyRecordOf("e1", {
        actionCalls: [actionCall("root-action", ActionCallStatus.Succeeded, { output: 0 })],
        children: [child],
      }),
    );

    expect(calls.map((call) => [call.boundary, call.name])).toEqual([
      [ShadowBoundary.Action, "root-action"],
      [ShadowBoundary.Action, "child-action"],
      [ShadowBoundary.A2A, "depot-agent.agentCard"],
    ]);
  });
});
