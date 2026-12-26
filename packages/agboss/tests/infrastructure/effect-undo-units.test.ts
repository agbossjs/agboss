/** #1621, #1850: unit tests for effect-undo-read, effect-undo rules, and in-memory undo/reliance. */
import { describe, expect, it } from "vitest";
import { EffectErasedError } from "../../src/core/erasure-errors.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import {
  assertBusinessKeyed,
  assertNotUndone,
  EffectUndoState,
  otherVisitOf,
  Reliance,
  relianceOn,
  reliantOf,
  UndoMark,
  undoMarkOn,
  visitOf,
} from "../../src/infrastructure/effect-undo.js";
import {
  effectUndoTargetOf,
  isUndoneForOther,
  noteEffectUndoTarget,
  readFencedUndoState,
  registerFencedUndoReader,
} from "../../src/infrastructure/effect-undo-read.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import {
  inMemoryUndoStateOf,
  markedCall,
  markedEffect,
  reliedCall,
  reliedEffect,
} from "../../src/infrastructure/in-memory-effect-undo.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import { stepIdentityOf } from "../../src/infrastructure/step-rows.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import { keyOf } from "../../src/testing/contracts/fenced-effect-data.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";
import { hours } from "../../src/units/index.js";

const lease: ExecutionLease = {
  tenantId: "acme",
  rootExecutionId: "root-1",
  holderInstanceId: "inst-1",
  token: 1,
  expiresAt: new Date("2026-01-01T01:00:00.000Z"),
  remaining: hours(1),
};

const bizKey = (overrides: Record<string, unknown> = {}) =>
  effectKeyForTesting(keyOf(lease), {
    name: "charge",
    businessKey: "biz-1",
    businessKeyHash: "hash-1",
    origin: { executionId: "exec-1", nodeId: "pay", visitNumber: 1 },
    ...overrides,
  });

const callRecord = (overrides: Partial<OutboundCallRecord> = {}): OutboundCallRecord => ({
  tenantId: "acme",
  rootExecutionId: "root-1",
  executionId: "exec-1",
  workflow: "wf",
  target: "stripe",
  operation: "charge",
  name: "charge",
  idempotencyKey: "exec-1:pay:1:charge",
  request: '{"amount":10}',
  status: OutboundCallStatus.Completed,
  attempt: 1,
  attemptOwner: "owner-1",
  token: 1,
  leaseExecutionId: "root-1",
  step: { nodeId: "pay", visitNumber: 1 },
  recordedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

describe("effect-undo-read", () => {
  it("notes and retrieves targets only for non-null objects, ignoring null and primitives", () => {
    const key = bizKey();
    const target = { kind: "fenced" as const, key };
    const error = new Error("undone");

    expect(() => {
      noteEffectUndoTarget(null, target);
      noteEffectUndoTarget("str", target);
      noteEffectUndoTarget(42, target);
      noteEffectUndoTarget(undefined, target);
    }).not.toThrow();
    expect(effectUndoTargetOf(null)).toBeUndefined();
    expect(effectUndoTargetOf("str")).toBeUndefined();
    expect(effectUndoTargetOf(new Error("other"))).toBeUndefined();

    noteEffectUndoTarget(error, target);
    expect(effectUndoTargetOf(error)).toBe(target);
  });

  it("registers a configurable, non-enumerable reader and guards missing store or non-function reader", async () => {
    const key = bizKey();
    const state1 = { undoState: EffectUndoState.Begun, makerId: "m-1", reliedBy: undefined };
    const state2 = { undoState: EffectUndoState.Refused, makerId: "m-2", reliedBy: undefined };
    const store: object = { label: "s" };

    expect(await readFencedUndoState(undefined, key)).toBeUndefined();
    expect(await readFencedUndoState(store, key)).toBeUndefined();

    registerFencedUndoReader(store, () => Promise.resolve(state1));
    expect(await readFencedUndoState(store, key)).toEqual(state1);
    expect(await readFencedUndoState({ ...store }, key)).toBeUndefined();

    registerFencedUndoReader(store, () => Promise.resolve(state2));
    expect(await readFencedUndoState(store, key)).toEqual(state2);
  });

  it("isUndoneForOther requires a mark, another known maker, no unlisted reliances, and caller not listed", () => {
    const otherReliant = { executionId: "other", rootExecutionId: "r-other" };
    const selfReliant = { executionId: "me", rootExecutionId: "r-me" };

    expect(isUndoneForOther("me", undefined)).toBe(false);
    expect(
      isUndoneForOther("me", { undoState: undefined, makerId: "maker", reliedBy: undefined }),
    ).toBe(false);
    expect(
      isUndoneForOther("me", {
        undoState: EffectUndoState.Begun,
        makerId: undefined,
        reliedBy: undefined,
      }),
    ).toBe(false);
    expect(
      isUndoneForOther("me", {
        undoState: EffectUndoState.Begun,
        makerId: "me",
        reliedBy: undefined,
      }),
    ).toBe(false);
    expect(
      isUndoneForOther("me", {
        undoState: EffectUndoState.Begun,
        makerId: "maker",
        reliedBy: { executions: [], unlistedReliances: 1 },
      }),
    ).toBe(false);
    expect(
      isUndoneForOther("me", {
        undoState: EffectUndoState.Begun,
        makerId: "maker",
        reliedBy: { executions: [selfReliant, otherReliant] },
      }),
    ).toBe(false);
    expect(
      isUndoneForOther("me", {
        undoState: EffectUndoState.Begun,
        makerId: "maker",
        reliedBy: { executions: [otherReliant] },
      }),
    ).toBe(true);
    expect(
      isUndoneForOther("me", {
        undoState: EffectUndoState.Refused,
        makerId: "maker",
        reliedBy: undefined,
      }),
    ).toBe(true);
  });
});

describe("effect-undo pure rules", () => {
  it("visitOf omits itemIndex when undefined and keeps it when defined", () => {
    expect(visitOf({ nodeId: "pay", visitNumber: 2 })).toStrictEqual({
      nodeId: "pay",
      visitNumber: 2,
    });
    expect(visitOf({ nodeId: "pay", visitNumber: 2, itemIndex: 3 })).toStrictEqual({
      nodeId: "pay",
      visitNumber: 2,
      itemIndex: 3,
    });
  });

  it("reliantOf defaults missing origin to empty nodeId and visitNumber 0", () => {
    const key = bizKey({ origin: undefined });
    expect(reliantOf(key).visit).toStrictEqual({ nodeId: "", visitNumber: 0 });
  });

  it("assertBusinessKeyed throws an unissued key error naming the effect", () => {
    const key = effectKeyForTesting(keyOf(lease), { name: "pay", businessKey: undefined });
    expect(() => {
      assertBusinessKeyed(key);
    }).toThrow('"pay" has no business key: nobody else is given its effect');
  });

  it("otherVisitOf returns undefined when key has no origin", () => {
    expect(otherVisitOf({ origin: undefined }, { nodeId: "pay", visitNumber: 1 })).toBeUndefined();
  });

  it("undoMarkOn ignores the maker's own execution in reliedBy, preserves Begun without writes, and sets Refused for isHeld", () => {
    const key = bizKey();
    const by = "a".repeat(64);
    const selfOnly = { executions: [{ executionId: "exec-1", rootExecutionId: "root-1" }] };

    expect(
      undoMarkOn(key, { maker: "exec-1", by }, { maker: "exec-1", reliedBy: selfOnly }),
    ).toStrictEqual({
      answer: { mark: UndoMark.Marked },
      facts: { undoState: EffectUndoState.Begun, undoBegunBy: by },
    });

    expect(
      undoMarkOn(
        key,
        { maker: "exec-1", by, isHeld: true },
        { maker: "exec-1", undoState: EffectUndoState.Begun, undoBegunBy: by, reliedBy: selfOnly },
      ),
    ).toStrictEqual({ answer: { mark: UndoMark.Marked } });

    expect(
      undoMarkOn(key, { maker: "exec-1", by, isHeld: true }, { maker: "exec-1" }),
    ).toStrictEqual({
      answer: { mark: UndoMark.Marked },
      facts: { undoState: EffectUndoState.Refused, undoBegunBy: by },
    });
  });

  it("relianceOn handles missing visits for own execution and returns exact { isGiven: false } shapes", () => {
    const reliant = reliantOf(bizKey());

    expect(
      relianceOn(
        reliant,
        { undoState: undefined, reliedBy: { executions: [] }, isCleared: false },
        { isOwnExecution: true },
      ),
    ).toStrictEqual({
      isGiven: true,
      reliedBy: { executions: [], visits: [reliant.visit] },
    });

    expect(
      relianceOn(reliant, { undoState: EffectUndoState.Begun, isCleared: false }, {}),
    ).toStrictEqual({ isGiven: false });

    expect(relianceOn(reliant, { undoState: undefined, isCleared: true }, {})).toStrictEqual({
      isGiven: false,
    });

    expect(
      relianceOn(
        reliant,
        { undoState: EffectUndoState.Refused, isCleared: false },
        { isOwnExecution: true },
      ),
    ).toStrictEqual({ isGiven: false });

    expect(
      relianceOn(reliant, { undoState: EffectUndoState.Refused, isCleared: false }, {}),
    ).toStrictEqual({ isGiven: false });
  });

  it("assertNotUndone allows unmarked, guards missing maker/origin, throws for Begun or own execution with effect and hash", () => {
    const key = bizKey();

    expect(() => {
      assertNotUndone(key, undefined, "exec-1");
    }).not.toThrow();

    expect(() => {
      assertNotUndone(
        { name: "charge", businessKeyHash: "hash-1" },
        EffectUndoState.Refused,
        undefined,
      );
    }).not.toThrow();

    expect(() => {
      assertNotUndone(
        { name: "charge", businessKeyHash: "hash-1" },
        EffectUndoState.Refused,
        "exec-1",
      );
    }).not.toThrow();

    for (const [undoState, makerId] of [
      [EffectUndoState.Refused, "exec-1"],
      [EffectUndoState.Begun, "other-exec"],
    ] as const) {
      let caught: unknown;
      try {
        assertNotUndone(key, undoState, makerId);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(IdempotencyError.EffectUndone);
      expect(caught).toMatchObject({ effect: "charge", businessKeyHash: "hash-1" });
    }
  });
});

describe("in-memory-effect-undo", () => {
  it("leaves the stored call record untouched when a mark writes no facts", () => {
    const database = new InMemoryDatabase();
    const key = bizKey();
    const row = stepIdentityOf(key);
    const stored = callRecord({ status: OutboundCallStatus.Pending });
    database.outboundCalls.set(row, stored);

    expect(markedCall(database, key, { maker: "owner-1", by: "a".repeat(64) })).toEqual({
      mark: UndoMark.Pending,
    });
    expect(database.outboundCalls.get(row)).toBe(stored);
  });

  it("refuses markedCall and reliedCall on an erased call row", () => {
    const database = new InMemoryDatabase();
    const key = bizKey();
    const row = stepIdentityOf(key);
    database.outboundCallScopes.set(row, { isErased: true });

    expect(() => markedCall(database, key, { by: "a".repeat(64) })).toThrow(EffectErasedError);
    expect(() => reliedCall(database, key, {}, "2026-01-01T00:00:00.000Z")).toThrow(
      EffectErasedError,
    );
  });

  it("treats an emptied call request as cleared and returns updated reliedBy on first reliance and keeps existing on repeat", () => {
    const database = new InMemoryDatabase();
    const key = bizKey({ origin: { executionId: "other-exec", nodeId: "step", visitNumber: 1 } });
    const row = stepIdentityOf(key);
    const existingReliant = { executionId: "other-exec", rootExecutionId: "root-1" };

    database.outboundCalls.set(
      row,
      callRecord({
        request: "",
        undoState: EffectUndoState.Refused,
        reliedBy: { executions: [existingReliant] },
      }),
    );
    expect(reliedCall(database, key, {}, "2026-01-01T00:00:00.000Z")).toEqual({
      reliance: Reliance.Undone,
    });

    database.outboundCalls.set(row, callRecord({ request: "Stryker was here!" }));
    const first = reliedCall(database, key, {}, "2026-01-01T00:00:01.000Z");
    expect(first.reliance).toBe(Reliance.Relied);
    if (first.reliance === Reliance.Relied) {
      expect(first.record.reliedBy).toEqual({ executions: [existingReliant] });
    }
    const afterFirst = database.outboundCalls.get(row);
    const second = reliedCall(database, key, {}, "2026-01-01T00:00:02.000Z");
    expect(second.reliance).toBe(Reliance.Relied);
    if (second.reliance === Reliance.Relied) {
      expect(second.record.reliedBy).toEqual({ executions: [existingReliant] });
    }
    expect(database.outboundCalls.get(row)).toBe(afterFirst);
  });

  it("refuses markedEffect and reliedEffect on an erased row and treats empty result as cleared", () => {
    const database = new InMemoryDatabase();
    const key = bizKey({ origin: { executionId: "other-exec", nodeId: "step", visitNumber: 1 } });
    const row = stepIdentityOf(key);
    const existingReliant = { executionId: "other-exec", rootExecutionId: "root-1" };

    database.fencedEffectResults.set(row, {
      scopeKey: key.scopeKey,
      token: 1,
      storedAt: 1,
      expiresAt: null,
      result: null,
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    expect(() => markedEffect(database, key, { by: "a".repeat(64) })).toThrow(EffectErasedError);
    expect(() => reliedEffect(database, key, {})).toThrow(EffectErasedError);

    database.fencedEffectResults.set(row, {
      scopeKey: key.scopeKey,
      token: 1,
      storedAt: 1,
      expiresAt: null,
      result: "",
      undoState: EffectUndoState.Refused,
      reliedBy: { executions: [existingReliant] },
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    expect(reliedEffect(database, key, {})).toEqual({ reliance: Reliance.Undone });

    database.fencedEffectResults.set(row, {
      scopeKey: key.scopeKey,
      token: 1,
      storedAt: 1,
      expiresAt: null,
      result: '"Stryker was here!"',
      undoState: EffectUndoState.Refused,
      reliedBy: { executions: [existingReliant] },
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    expect(reliedEffect(database, key, {})).toMatchObject({
      reliance: Reliance.Relied,
      record: { result: "Stryker was here!" },
    });
  });

  it("inMemoryUndoStateOf handles missing, erased, cleared, unmarked, and marked rows with or without origin", async () => {
    const database = new InMemoryDatabase();
    const key = bizKey();
    const row = stepIdentityOf(key);

    expect(await inMemoryUndoStateOf(database, key)).toBeUndefined();

    database.fencedEffectResults.set(row, {
      scopeKey: key.scopeKey,
      token: 1,
      storedAt: 1,
      expiresAt: null,
      result: null,
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    expect(await inMemoryUndoStateOf(database, key)).toBeUndefined();

    database.fencedEffectResults.set(row, {
      scopeKey: key.scopeKey,
      token: 1,
      storedAt: 1,
      expiresAt: null,
      result: "",
      undoState: EffectUndoState.Refused,
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    expect(await inMemoryUndoStateOf(database, key)).toStrictEqual({
      undoState: EffectUndoState.Begun,
      makerId: undefined,
      reliedBy: undefined,
    });

    const reliedBy = { executions: [{ executionId: "other", rootExecutionId: "root-2" }] };
    database.fencedEffectResults.set(row, {
      scopeKey: key.scopeKey,
      token: 1,
      storedAt: 1,
      expiresAt: null,
      result: '"ok"',
      origin: { executionId: "exec-1", nodeId: "pay", visitNumber: 1 },
      undoState: EffectUndoState.Refused,
      reliedBy,
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    expect(await inMemoryUndoStateOf(database, key)).toStrictEqual({
      undoState: EffectUndoState.Refused,
      makerId: "exec-1",
      reliedBy,
    });

    database.fencedEffectResults.set(row, {
      scopeKey: key.scopeKey,
      token: 1,
      storedAt: 1,
      expiresAt: null,
      result: '"Stryker was here!"',
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    expect(await inMemoryUndoStateOf(database, key)).toStrictEqual({
      undoState: undefined,
      makerId: undefined,
      reliedBy: undefined,
    });
  });
});
