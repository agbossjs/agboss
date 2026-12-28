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
import { StoreError } from "../../src/core/error-families/store-errors.js";
import {
  EffectMaker,
  effectsOfStep,
  keyedEffectsOf,
} from "../../src/flow/context/effect-makers.js";
import type { StepDescriptor } from "../../src/flow/context/execution-context.js";
import type { FrameSpec } from "../../src/flow/context/frame.js";
import { KeyedEffectKind } from "../../src/flow/context/keyed-effects.js";
import {
  givenInStep,
  replayWriterOf,
  writerOfJoined,
} from "../../src/infrastructure/fenced-effect-writer.js";
import { prunedCallsAt, prunedFencedAt } from "../../src/infrastructure/in-memory-effect-expiry.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import {
  StoredMixedEffects,
  StoredSkippedUndo,
  StoredStepEffects,
} from "../../src/infrastructure/stored-effects.js";
import { asFixture } from "../helpers/as-fixture.js";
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

    expect(
      relianceOn(
        reliant,
        {
          undoState: EffectUndoState.Begun,
          reliedBy: {
            executions: [
              { executionId: reliant.executionId, rootExecutionId: reliant.rootExecutionId },
            ],
          },
          isCleared: false,
        },
        {},
      ),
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

const frameOf = (executionId: string): FrameSpec => {
  const step = asFixture<StepDescriptor>({
    nodeId: "pay",
    visitNumber: 1,
    idempotencyKey: `${executionId}:pay:1`,
  });
  return {
    execution: { executionId },
    step,
  } as FrameSpec;
};

describe("fenced-effect-writer", () => {
  it("replayWriterOf handles cleared rows, missing origins, invalid unmarked origins, and attaches the undo target", () => {
    const key = bizKey();
    const ownKey = effectKeyForTesting(keyOf(lease), {
      name: "charge",
      businessKey: undefined,
      origin: { executionId: "exec-1", nodeId: "pay", visitNumber: 1 },
    });

    let caught: unknown;
    try {
      replayWriterOf(key, {
        fingerprint: key.fingerprint,
        origin: key.origin,
        result: "",
        undoState: EffectUndoState.Refused,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IdempotencyError.EffectUndone);
    expect(effectUndoTargetOf(caught)).toStrictEqual({ kind: "fenced", key });

    let clearedUnmarked: unknown;
    try {
      replayWriterOf(key, {
        fingerprint: key.fingerprint,
        origin: { executionId: "other-exec", nodeId: "pay", visitNumber: 1 },
        result: "",
        undoState: undefined,
      });
    } catch (error) {
      clearedUnmarked = error;
    }
    expect(clearedUnmarked).toBeInstanceOf(IdempotencyError.EffectUndone);

    let noOriginUndone: unknown;
    try {
      replayWriterOf(key, {
        fingerprint: key.fingerprint,
        origin: undefined,
        undoState: EffectUndoState.Begun,
      });
    } catch (error) {
      noOriginUndone = error;
    }
    expect(noOriginUndone).toBeInstanceOf(IdempotencyError.EffectUndone);

    expect(
      replayWriterOf(key, {
        fingerprint: key.fingerprint,
        origin: key.origin,
        result: "Stryker was here!",
      }),
    ).toStrictEqual({});
    expect(
      replayWriterOf(ownKey, {
        fingerprint: ownKey.fingerprint,
        origin: "not-an-origin",
      }),
    ).toStrictEqual({});
    expect(replayWriterOf(key, { fingerprint: key.fingerprint, origin: undefined })).toStrictEqual({
      isWriterUnknown: true,
    });
    expect(replayWriterOf(key, { fingerprint: key.fingerprint, origin: null })).toStrictEqual({
      isWriterUnknown: true,
    });
    expect(replayWriterOf(ownKey, { fingerprint: ownKey.fingerprint, origin: null })).toStrictEqual(
      {},
    );
  });

  it("writerOfJoined preserves unknown writer and falls back from replayedFrom to leader origin", () => {
    const leader = bizKey({ origin: { executionId: "exec-a", nodeId: "a", visitNumber: 1 } });
    const follower = bizKey({ origin: { executionId: "exec-b", nodeId: "b", visitNumber: 1 } });
    const earlier = { executionId: "exec-c", nodeId: "c", visitNumber: 2 };

    expect(writerOfJoined(follower, leader, { isWriterUnknown: true })).toStrictEqual({
      isWriterUnknown: true,
    });
    expect(writerOfJoined(follower, leader, { replayedFrom: earlier })).toStrictEqual({
      replayedFrom: earlier,
    });
    expect(writerOfJoined(follower, leader, {})).toStrictEqual({ replayedFrom: leader.origin });
    expect(writerOfJoined(leader, leader, {})).toStrictEqual({});
  });

  it("givenInStep handles missing frame, non-business keys, compensations, unknown outcomes, retries, and undone reliance", async () => {
    const ownKey = effectKeyForTesting(keyOf(lease), {
      name: "charge",
      businessKey: undefined,
      origin: { executionId: "exec-1", nodeId: "pay", visitNumber: 1 },
    });
    let relyCalls = 0;
    const neverRelyOn = (): Promise<never> => {
      relyCalls += 1;
      return Promise.reject(new Error("unexpected relyOn call"));
    };
    const noFrame = await givenInStep(ownKey, undefined, {
      run: () => Promise.resolve({ token: 1 }),
      relyOn: neverRelyOn,
    });
    expect(noFrame).toStrictEqual({ token: 1 });
    expect(relyCalls).toBe(0);

    let noFrameBizRuns = 0;
    const noFrameBiz = await givenInStep(bizKey(), undefined, {
      run: () => {
        noFrameBizRuns += 1;
        if (noFrameBizRuns > 1) return Promise.reject(new Error("unexpected noFrameBiz retry"));
        return Promise.resolve({
          token: 1,
          replayedFrom: { executionId: "exec-1", nodeId: "pay", visitNumber: 1 },
        });
      },
      relyOn: neverRelyOn,
    });
    expect(noFrameBiz.token).toBe(1);
    expect(relyCalls).toBe(0);

    const noBizUnknown = await givenInStep(ownKey, frameOf("exec-1"), {
      run: () => Promise.resolve({ token: 1, isWriterUnknown: true as const }),
      relyOn: neverRelyOn,
    });
    expect(noBizUnknown.token).toBe(1);
    expect(relyCalls).toBe(0);

    const compKey = bizKey({
      isCompensation: true,
      origin: { executionId: "exec-1", nodeId: "undo", visitNumber: 1 },
    });
    await givenInStep(compKey, frameOf("exec-1"), {
      run: () =>
        Promise.resolve({
          token: 1,
          replayedFrom: { executionId: "exec-1", nodeId: "pay", visitNumber: 1 },
        }),
      relyOn: neverRelyOn,
    });
    expect(relyCalls).toBe(0);

    const unknownFrame = frameOf("exec-1");
    await expect(
      givenInStep(ownKey, unknownFrame, {
        run: () =>
          Promise.reject(
            new StoreError.OutcomeUnknown({
              store: "s",
              operation: "op",
              source: StoreOutcomeSource.Transport,
            }),
          ),
        relyOn: neverRelyOn,
      }),
    ).rejects.toThrow();
    expect(effectsOfStep(unknownFrame.step)).toHaveLength(1);

    const knownFrame = frameOf("exec-1");
    await expect(
      givenInStep(ownKey, knownFrame, {
        run: () => Promise.reject(new StoreError.UnreadableRecord({ record: "r", fields: "f" })),
        relyOn: neverRelyOn,
      }),
    ).rejects.toThrow(StoreError.UnreadableRecord);
    expect(effectsOfStep(knownFrame.step)).toHaveLength(0);

    const unknownWriterFrame = frameOf("exec-1");
    const relyRequests: unknown[] = [];
    let runs = 0;
    const retried = await givenInStep(bizKey(), unknownWriterFrame, {
      run: () => {
        runs += 1;
        if (runs > 5) return Promise.reject(new Error("unexpected retry loop"));
        if (runs <= 3) return Promise.resolve({ token: runs, isWriterUnknown: true as const });
        return Promise.resolve({ token: runs });
      },
      relyOn: (request) => {
        relyRequests.push(request);
        if (relyRequests.length > 5) return Promise.reject(new Error("unexpected relyOn loop"));
        if (runs === 1)
          return Promise.resolve({
            reliance: Reliance.Relied,
            record: { token: 99, isWriterUnknown: true as const },
          });
        if (runs === 2)
          return Promise.resolve({
            reliance: Reliance.Relied,
            record: { token: 2 },
          });
        return Promise.resolve({ reliance: Reliance.Missing });
      },
    });
    expect(retried).toStrictEqual({ token: 4 });
    expect(relyRequests).toStrictEqual([{}, {}, {}]);
    expect(effectsOfStep(unknownWriterFrame.step)).toStrictEqual([
      {
        name: "charge",
        maker: EffectMaker.Own,
        keyed: {
          kind: KeyedEffectKind.Write,
          name: "charge",
          businessKey: "biz-1",
          businessKeyHash: "hash-1",
          maker: "exec-1",
          expiresAt: null,
        },
      },
    ]);

    const undoneFrame = frameOf("exec-1");
    let undoneErr: unknown;
    let undoneRuns = 0;
    try {
      await givenInStep(bizKey(), undoneFrame, {
        run: () => {
          undoneRuns += 1;
          if (undoneRuns > 1) return Promise.reject(new Error("unexpected undone retry"));
          return Promise.resolve({ token: 1, isWriterUnknown: true as const });
        },
        relyOn: () => Promise.resolve({ reliance: Reliance.Undone }),
      });
    } catch (error) {
      undoneErr = error;
    }
    expect(undoneErr).toBeInstanceOf(IdempotencyError.EffectUndone);
    expect(undoneErr).toMatchObject({ effect: "charge", businessKeyHash: "hash-1" });
    expect(effectUndoTargetOf(undoneErr)).toStrictEqual({ kind: "fenced", key: bizKey() });
    expect(keyedEffectsOf(undoneFrame.step)).toStrictEqual([]);
  });
});

describe("in-memory-effect-expiry", () => {
  it("prunes marks, deletes erased marked fenced rows, and empties non-erased marked rows", () => {
    const database = new InMemoryDatabase();
    const k1 = bizKey({ name: "a" });
    const k2 = bizKey({ name: "b" });
    const r1 = stepIdentityOf(k1);
    const r2 = stepIdentityOf(k2);
    database.fencedEffectResults.set(r1, {
      scopeKey: k1.scopeKey,
      token: 1,
      storedAt: 1,
      expiresAt: 10,
      result: '"secret"',
      undoState: EffectUndoState.Begun,
      isErased: true,
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    database.fencedEffectResults.set(r2, {
      scopeKey: k2.scopeKey,
      token: 1,
      storedAt: 1,
      expiresAt: 10,
      result: '"secret"',
      undoState: EffectUndoState.Begun,
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    database.fencedEffectMarks.set("scope-1", {
      highestToken: 1,
      storedAt: 1,
      expiresAt: 10,
    });

    expect(prunedFencedAt(database, 10)).toBe(3);
    expect(database.fencedEffectResults.has(r1)).toBe(false);
    expect(database.fencedEffectResults.get(r2)).toMatchObject({ result: "", expiresAt: null });
    expect(database.fencedEffectMarks.has("scope-1")).toBe(false);
  });

  it("prunes call expiries and order entries, deleting erased marked calls and emptying non-erased ones", () => {
    const database = new InMemoryDatabase();
    const k1 = bizKey({ name: "c1" });
    const k2 = bizKey({ name: "c2" });
    const k3 = bizKey({ name: "c3" });
    const r1 = stepIdentityOf(k1);
    const r2 = stepIdentityOf(k2);
    const r3 = stepIdentityOf(k3);
    database.outboundCalls.set(r1, callRecord({ undoState: EffectUndoState.Begun }));
    database.outboundCallScopes.set(r1, { isErased: true });
    database.outboundCallExpiries.set(r1, 10);
    database.outboundCallOrder.set(r1, 1);

    database.outboundCalls.set(r2, callRecord({ undoState: EffectUndoState.Begun }));
    database.outboundCallScopes.set(r2, {});
    database.outboundCallExpiries.set(r2, 10);
    database.outboundCallOrder.set(r2, 2);

    database.outboundCallExpiries.set(r3, 10);
    database.outboundCallOrder.set(r3, 3);

    expect(prunedCallsAt(database, 10)).toBe(3);
    expect(database.outboundCalls.has(r1)).toBe(false);
    expect(database.outboundCallExpiries.has(r1)).toBe(false);
    expect(database.outboundCallOrder.has(r1)).toBe(false);
    expect(database.outboundCalls.get(r2)?.request).toBe("");
    expect(database.outboundCallExpiries.has(r2)).toBe(false);
    expect(database.outboundCallExpiries.has(r3)).toBe(false);
    expect(database.outboundCallOrder.has(r3)).toBe(false);
  });
});

describe("stored-effects schemas", () => {
  it("validates required fields for mixed effects, skipped undo, and step effects", () => {
    const validStep = {
      keyed: [
        {
          kind: KeyedEffectKind.Call,
          name: "charge",
          businessKey: "bk",
          expiresAt: null,
          madeBy: { nodeId: "pay", visitNumber: 1 },
          isDeclined: true as const,
        },
      ],
      besides: ["note"],
    };
    expect(StoredStepEffects.parse(validStep)).toStrictEqual(validStep);
    expect(() => StoredStepEffects.parse({})).toThrow();
    expect(() => StoredStepEffects.parse({ keyed: [{}], besides: [] })).toThrow();
    expect(() =>
      StoredStepEffects.parse({
        keyed: [{ ...validStep.keyed[0], madeBy: {} }],
        besides: [],
      }),
    ).toThrow();
    expect(() =>
      StoredStepEffects.parse({
        keyed: [{ ...validStep.keyed[0], isDeclined: false }],
        besides: [],
      }),
    ).toThrow();

    const validSkipped = { otherSteps: [], others: [] };
    expect(StoredSkippedUndo.parse(validSkipped)).toStrictEqual(validSkipped);

    const validMixed = {
      own: ["a"],
      others: [{ name: "b" }],
      reliedOn: [{ name: "c", executionIds: ["exec-2"] }],
    };
    expect(StoredMixedEffects.parse(validMixed)).toStrictEqual(validMixed);
    expect(() => StoredMixedEffects.parse({})).toThrow();
    expect(() => StoredMixedEffects.parse({ own: [], others: [], reliedOn: [{}] })).toThrow();
  });
});
