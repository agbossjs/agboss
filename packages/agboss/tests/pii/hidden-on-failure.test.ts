/**
 * #1763 — hiding is done after the work, so a value that cannot be hidden is shown as nothing of it and never as an error:
 * the record of a finished child, a finish line, an event of a step that ran, an outbound call's answer.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { errorRecordOf } from "../../src/core/error-record.js";
import { Text } from "../../src/dto/index.js";
import { displayMask } from "../../src/dto/redact.js";
import { maskedOwnRecords } from "../../src/flow/runtime/child-own.js";
import { PiiAction } from "../../src/index.js";
import { maskedPendingOf } from "../../src/app/record-masks.js";
import { answeredResultOf, reportedResultOf } from "../../src/app/result.js";
import { hiddenLaterOr, hiddenOr, NOT_HIDDEN } from "../../src/pii/hidden-on-failure.js";
import { maskedFinishOutput, maskedStartInput } from "../../src/pii/final-output-mask.js";
import { ownValuesHidden, shownErrorOf } from "../../src/pii/known-records.js";
import { jsonCopyOf } from "../../src/pii/parsed-json.js";
import { outcomeOf } from "../../src/run/finish.js";

const CARD = "4111-1111-1111-1111";

class CardDto {
  @Text({ prompt: "the card", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

/** A value no walk gets through: reading its card throws, naming it. */
const hostile = (): object =>
  Object.defineProperty({}, "cardNumber", {
    enumerable: true,
    get: () => {
      throw new RangeError(`Maximum call stack size exceeded at ${CARD}`);
    },
  });

const nodes = new Map([
  [
    "finish",
    { declaration: { kind: "workflow-finish", options: { output: CardDto } }, component: CardDto },
  ],
  [
    "start",
    { declaration: { kind: "workflow-start", options: { input: CardDto } }, component: CardDto },
  ],
]);
const graph = { nodes, dtos: new Map([["CardDto", CardDto]]) } as never;
const throwing = () => Promise.reject(new Error("the mask failed"));

describe("#1763: what cannot be hidden is shown as nothing of it", () => {
  it("gives what hides, else what stands in place of it", async () => {
    const fail = (): string => {
      throw new Error("no");
    };
    expect(hiddenOr(() => "shown", fail)).toBe("shown");
    expect(hiddenOr(fail, () => "instead")).toBe("instead");
    expect(await hiddenLaterOr(() => Promise.resolve("shown"), fail)).toBe("shown");
    expect(await hiddenLaterOr(throwing, () => "instead")).toBe("instead");
  });

  it("a finish's output and a start's input", () => {
    expect(maskedFinishOutput(graph, "finish", hostile(), displayMask)).toBe(NOT_HIDDEN);
    expect(maskedStartInput(graph, "start", hostile(), displayMask)).toBe(NOT_HIDDEN);
  });

  it("every part of an ended execution's own records, the rest of them as they are", () => {
    const error = { ...errorRecordOf(new Error(`refused ${CARD}`)), details: { note: CARD } };
    const call = { agent: "desk-agent", input: hostile(), output: hostile(), error };
    const own = {
      scope: [{ value: hostile(), field: "card" }],
      actionCalls: [{ action: "charge", input: hostile(), output: { ok: true } }],
      a2aCalls: [call],
      steps: [{ nodeId: "charge", error }],
    } as never;

    const kept = maskedOwnRecords({ graph }, own, "default");

    expect(JSON.stringify(kept)).not.toContain(CARD);
    expect(kept).toMatchObject({
      scope: [{ value: NOT_HIDDEN, field: "card" }],
      actionCalls: [{ action: "charge", input: NOT_HIDDEN }],
      a2aCalls: [{ agent: "desk-agent", input: expect.any(String), output: expect.any(String) }],
      steps: [{ nodeId: "charge", error: { name: NOT_HIDDEN, message: NOT_HIDDEN } }],
    });
  });

  it("an error's details that cannot be hidden are left out, its text is hidden whole", () => {
    const hide = ownValuesHidden({ graph }, hostile());
    const error = { ...errorRecordOf(new Error(CARD)), details: { note: CARD } };

    const shown = shownErrorOf(error, hide);
    expect(shown.message).toBe(NOT_HIDDEN);
    expect(shown).not.toHaveProperty("details");
    expect(shownErrorOf(error, (value) => value)).toEqual(error);
  });

  it("the finish line of an execution that finished", async () => {
    const state = { finish: "finish", output: { text: CARD }, path: [] } as never;
    const outcome = await outcomeOf(state, [], false, { value: throwing } as never);

    expect(outcome).toMatchObject({
      status: "answered",
      replyWith: `finish finish: "${NOT_HIDDEN}"`,
    });
  });

  it("a child's pending pause: who waits and where, never what it asked", async () => {
    const pii = { observability: { value: throwing } };
    const pause = {
      ...{ childExecutionId: "child-1", step: "ask", target: "approve", respondent: "owner" },
      ...{ input: { card: CARD }, trail: [{ reason: CARD }] },
    };
    const [shown] = await maskedPendingOf({ graph, pii } as never, [pause]);

    expect(shown).toEqual({ ...pause, input: { hidden: NOT_HIDDEN }, trail: [] });
  });

  it("an event no mask gets through reaches no observer, is told, and fails nothing", async () => {
    const seen: unknown[] = [];
    const failures: unknown[][] = [];
    const observer = { onActionEnd: (event: unknown) => void seen.push(event) };
    const manager = new ExecutionObserverManager([observer], (...failure) => {
      failures.push(failure);
    }).masked(throwing);

    await manager.onActionEnd({ name: "charge", output: CARD } as never);

    expect(seen).toEqual([]);
    // never what the mask threw: it may hold the value it could not read
    expect(failures).toEqual([
      ["Object", "onActionEnd", new Error("the event could not be masked")],
    ]);
  });

  it("a result whose record cannot be masked is reported without it, and says so in the log", async () => {
    const warn = vi.fn();
    const pii = { observability: { value: throwing } };
    const result = {
      ...{ status: "finished", executionId: "execution-1", tenantId: "default", children: [] },
      record: { children: [], scope: [CARD] },
    } as never;

    const reported = await reportedResultOf(result, { graph, pii, log: { warn } } as never);

    expect(reported).toEqual({
      ...{ status: "finished", executionId: "execution-1", tenantId: "default", children: [] },
    });
    expect(warn.mock.calls).toEqual([
      [
        "execution.record-incomplete",
        expect.stringContaining("execution-1 is reported without its record"),
        { executionId: "execution-1", tenantId: "default" },
      ],
    ]);
  });

  it("a result whose pauses' answers cannot be read is given as it is, with a warning", async () => {
    const warn = vi.fn();
    const answers = { findPauseAnswersByTenantIdAndRootExecutionId: throwing };
    const result = {
      ...{ status: "finished", executionId: "execution-1", tenantId: "default" },
      children: [{ executionId: "child-1", workflow: { name: "child" }, children: [] }],
    } as never;

    const deps = { graph, pause: { answers }, log: { warn } } as never;
    expect(await answeredResultOf(result, deps)).toBe(result);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("a call's answer is a copy of its JSON, and itself when it has none", () => {
    const answer = { id: "7", at: new Date(0) };
    expect(jsonCopyOf(answer)).toEqual({ id: "7", at: "1970-01-01T00:00:00.000Z" });
    expect(jsonCopyOf(undefined)).toBeUndefined();
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(jsonCopyOf(cycle)).toBe(cycle);
    expect(jsonCopyOf(7n)).toBe(7n);
  });
});
