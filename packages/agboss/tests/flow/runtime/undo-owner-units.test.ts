/** #1621 — whose an effect is among the visits of one execution, and which charge a visit of an undo action is about. */
import { describe, expect, it, vi } from "vitest";
import { CompensationEntryStatus, type CompensationEntry } from "../../../src/flow/compensation.js";
import { KeyedEffectKind, type KeyedEffect } from "../../../src/flow/context/keyed-effects.js";
import { askedFor } from "../../../src/flow/runtime/compensation/undo-asks.js";
import {
  fallsWith,
  isForPerson,
  skippedEntries,
  undoChoiceOf,
} from "../../../src/flow/runtime/compensation/undo-choice.js";
import { keptAsLeft, leftEntryOf } from "../../../src/flow/runtime/compensation/undo-left.js";
import { markedFor, type EffectStores } from "../../../src/flow/runtime/compensation/undo-marks.js";
import {
  fallenWith,
  onlyReplayed,
  ownerOf,
  withKeptOwners,
} from "../../../src/flow/runtime/compensation/undo-owner.js";
import { heldForPerson } from "../../../src/flow/runtime/compensation/undo-person.js";
import {
  markedAsLeft,
  undoVerdictOf,
} from "../../../src/flow/runtime/compensation/undo-verdict.js";
import type { FrameSpec } from "../../../src/flow/context/frame.js";
import type { ExecutionTreeValue } from "../../../src/infrastructure/execution-tree.repository.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { mintedOwner } from "../../../src/infrastructure/attempt-owner.js";
import { otherVisitOf, undoerOf, UndoMark } from "../../../src/infrastructure/effect-undo.js";
import { HandOverSite } from "../../../src/infrastructure/execution-audit-log.repository.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { NO_UNDO } from "../../../src/flow/runtime/compensation/entry-status.js";
import { EffectOutcomeUnknownError } from "../../../src/flow/runtime/hold-errors.js";
import { closedOf, entryOf } from "./fixtures/compensation-entries.js";

const UNDO = "release-room-action";
const NODE = "reserve-room-action";
const charge = {
  name: "charge",
  kind: KeyedEffectKind.Write,
  maker: "root-1",
  businessKey: "order-42",
  expiresAt: null,
} as const;

/** Visit `visitNumber` of the step; `madeBy`: the visit whose charge it was given, absent: it made its own. */
function visitOf(
  visitNumber: number,
  madeBy?: number,
  more: Partial<CompensationEntry> = {},
): CompensationEntry {
  const entry = entryOf(`v-${String(visitNumber)}`, { sequence: visitNumber });
  const effect =
    madeBy === undefined ? charge : { ...charge, madeBy: { nodeId: NODE, visitNumber: madeBy } };
  return {
    ...entry,
    compensated: { ...entry.compensated, visitNumber },
    effects: { keyed: [effect], besides: [] },
    ...more,
  };
}

const ownershipIn = (entries: readonly CompensationEntry[], entry: CompensationEntry) => {
  const [effect] = entry.effects?.keyed ?? [];
  if (effect === undefined) throw new Error("no effect");
  return ownerOf(effect, entry, entries);
};
const ownerIn = (entries: readonly CompensationEntry[], entry: CompensationEntry) =>
  ownershipIn(entries, entry)?.step.visitNumber;
function fail(): never {
  throw new Error("no effect");
}
const FAILED = { status: CompensationEntryStatus.Committed, isFailedStep: true } as const;

describe("ownerOf", () => {
  it("the visit that made it is its own owner; another one's owner is that visit", () => {
    const entries = [visitOf(1), visitOf(2, 1)] as const;
    expect(entries.map((entry) => ownerIn(entries, entry))).toEqual([undefined, 1]);
  });

  it("the maker failed: the first later visit that was given it has it, for every other one", () => {
    const entries = [visitOf(1, undefined, FAILED), visitOf(2, 1), visitOf(3, 1)] as const;
    expect(ownerIn(entries, entries[1])).toBeUndefined();
    expect(ownerIn(entries, entries[2])).toBe(2);
  });

  it("the maker failed after two charges: each has the visit that was given that very one, also under a replaced secret", () => {
    const given = (visitNumber: number, digests: object): CompensationEntry => {
      const keyed = { ...charge, madeBy: { nodeId: NODE, visitNumber: 1 }, ...digests };
      return visitOf(visitNumber, 1, { effects: { keyed: [keyed], besides: [] } });
    };
    const entries = [
      visitOf(1, undefined, FAILED),
      given(2, { businessKey: "first" }),
      given(3, { businessKey: "second", previousBusinessKey: "second-old" }),
      given(4, { businessKey: "second" }),
      given(5, { businessKey: "second-old" }),
    ] as const;
    expect(ownerIn(entries, entries[2])).toBeUndefined();
    expect(ownerIn(entries, entries[3])).toBe(3);
    expect(ownerIn(entries, entries[4])).toBe(3);
  });

  it("the maker's action declares no undo: it stands when it succeeded, and names no undo; it passes the effect on when it failed", () => {
    const plain = { status: CompensationEntryStatus.Committed, compensator: NO_UNDO } as const;
    const again = visitOf(2, 1);
    expect(ownershipIn([visitOf(1, undefined, plain), again], again)).toEqual({
      step: { name: "charge", step: NODE, visitNumber: 1, undo: undefined, itemIndex: undefined },
    });
    const failed = visitOf(1, undefined, { ...plain, isFailedStep: true });
    expect(ownerIn([failed, again], again)).toBeUndefined();
  });

  it("the maker left nothing: nobody can say whether it stands, so it is not the visit's own", () => {
    const again = visitOf(2, 1);
    expect(ownershipIn([again], again)).toMatchObject({
      isUnsure: true,
      step: { step: NODE, visitNumber: 1 },
    });
    expect(onlyReplayed(again, [again])).toBeUndefined();
  });

  it("two items of one launch are two visits; a record without the item, of an older version, is the visit's own", () => {
    const item = (itemIndex: number, madeBy?: object): CompensationEntry => {
      const entry = visitOf(1, 1);
      const keyed = [{ ...charge, ...(madeBy === undefined ? {} : { madeBy }) } as KeyedEffect];
      return {
        ...entry,
        key: `item-${String(itemIndex)}`,
        compensated: { ...entry.compensated, itemIndex },
        effects: { keyed, besides: [] },
      };
    };
    const first = item(0);
    const second = item(1, { nodeId: NODE, visitNumber: 1, itemIndex: 0 });
    expect(ownerOf(second.effects?.keyed[0] ?? fail(), second, [first, second])).toMatchObject({
      step: { step: NODE, itemIndex: 0 },
    });
    const key = (itemIndex?: number) => ({
      origin: { executionId: "root-1", nodeId: NODE, visitNumber: 1, itemIndex },
    });
    const made = { nodeId: NODE, visitNumber: 1 };
    expect(otherVisitOf(key(1) as never, { ...made, itemIndex: 0 })).toEqual({
      ...made,
      itemIndex: 0,
    });
    expect(otherVisitOf(key(1) as never, made)).toBeUndefined();
  });

  it("a visit of the same number of another execution is not the maker", () => {
    const child = visitOf(1, undefined, { executionId: "child-1" });
    const own = visitOf(2, 1);
    expect(ownershipIn([child, own], own)).toMatchObject({ isUnsure: true });
  });
});

describe("undoVerdictOf", () => {
  it("the visit that paid left nothing: the undo does not run, at the end of the execution either, and nobody new is given the payment", async () => {
    const entry = visitOf(2, 1);
    const markUndoBegun = vi.fn((_key: unknown, _request: unknown) =>
      Promise.resolve({ mark: UndoMark.Marked }),
    );
    const lease = { scopeKey: "acme/root-1", tenantId: "acme", leaseExecutionId: "root-1" };
    const execution = { executionId: "root-1", threadId: "t-1", lease };
    const site = {
      ...{ entry, effects: entry.effects, compensator: UNDO, entries: () => [entry] },
      stores: { fencedEffects: { markUndoBegun } },
      frame: { execution, step: entry.compensated },
      isWholeRoot: () => Promise.resolve(true),
      ...{ isEnding: true, covers: () => true },
    };

    const { left, skipped } = await undoVerdictOf(
      asFixture<Parameters<typeof undoVerdictOf>[0]>(site),
    );

    expect(skipped).toBeUndefined();
    expect(left).toMatchObject({
      own: ["charge"],
      otherSteps: [{ name: "charge", step: NODE, visitNumber: 1 }],
    });
    expect(markUndoBegun).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ isHeld: true }),
    );
  });
});

describe("onlyReplayed", () => {
  it("not when it has an effect beside, a foreign one, or one of its own", () => {
    const maker = visitOf(1);
    const again = visitOf(2, 1);
    const besides = { keyed: again.effects?.keyed ?? [], besides: ["note"] };
    const visits = [maker, again];
    expect(onlyReplayed(again, visits)).toHaveLength(1);
    expect(onlyReplayed({ ...again, effects: besides }, visits)).toBeUndefined();
    expect(
      onlyReplayed({ ...again, foreign: { own: [], others: [{ name: "fee" }] } }, visits),
    ).toBeUndefined();
    expect(onlyReplayed(maker, visits)).toBeUndefined();
  });
});

describe("fallenWith", () => {
  it("itself, the failed, the undone, the skipped and the covered ones of its execution; no standing one", () => {
    const own = visitOf(1);
    const undoSkipped = { own: [], others: [] };
    const entries = [
      own,
      visitOf(2, 1, FAILED),
      closedOf(visitOf(3, 1)),
      visitOf(4, 1, { undoSkipped }),
      visitOf(5, 1),
      visitOf(6, 1),
      visitOf(7, 1, { executionId: "child-1" }),
    ];
    const fallen = fallenWith(own, entries, (one) => one.key === "v-5" || one.key === "v-7");
    expect([...new Set(fallen.map((one) => one.visitNumber))]).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("undoChoiceOf", () => {
  const aboutOf = (entries: readonly CompensationEntry[]) => {
    const choice = undoChoiceOf(entries, UNDO, {});
    return choice && { about: choice.about.key, isDecided: choice.isDecided === true };
  };

  it("the newest one that owes something, not one that was only given its charge", () => {
    expect(aboutOf([visitOf(1), visitOf(2, 1)])).toEqual({ about: "v-1", isDecided: false });
  });

  it("of two charges the newest, then the one before", () => {
    const [first, second] = [visitOf(1), visitOf(2)];
    expect(aboutOf([second, first])).toEqual({ about: "v-2", isDecided: false });
    expect(aboutOf([first, closedOf(second)])).toEqual({ about: "v-1", isDecided: false });
  });

  it("a skipped one is decided, and keeps its first reason", () => {
    const reason = { own: [], others: [{ name: "charge", executionId: "e-9" }] };
    const skipped = skippedEntries([visitOf(1)], reason);
    expect(aboutOf(skipped)).toEqual({ about: "v-1", isDecided: true });
    expect(undoChoiceOf(skipped, UNDO, {})?.notOwn).toEqual(reason);
    expect(skippedEntries(skipped, { own: [], others: [] })[0]?.undoSkipped).toEqual(reason);
  });

  it("nothing of this action", () => {
    expect(undoChoiceOf([visitOf(1)], "other-action", {})).toBeUndefined();
  });
});

describe("fallsWith", () => {
  const fallenOf = (entries: readonly CompensationEntry[]) => {
    const choice = undoChoiceOf(entries, UNDO, {});
    if (choice === undefined) throw new Error("no choice");
    return entries.filter(fallsWith(choice, entries)).map(({ key }) => key);
  };

  it("one refund for two visits: the one that paid, and the one that was only given its payment", () => {
    expect(fallenOf([visitOf(1), visitOf(2, 1)])).toEqual(["v-1", "v-2"]);
  });

  it("not a visit with an effect of its own, nor one its values do not name", () => {
    const again = visitOf(2, 1);
    const besides = { keyed: again.effects?.keyed ?? [], besides: ["note"] };
    const otherUndo = visitOf(4, 3, { compensator: "other-action" });
    const entries = [visitOf(1), visitOf(3), { ...again, effects: besides }, otherUndo];
    expect(fallenOf(entries)).toEqual(["v-3"]);
  });
});

describe("withKeptOwners", () => {
  const COMMITTED = { status: CompensationEntryStatus.Committed } as const;
  const keptIn = (moving: readonly CompensationEntry[], all: readonly CompensationEntry[]) =>
    withKeptOwners(moving, all).map(({ effects }) => effects?.keyed[0]?.keptBy?.visitNumber);

  it("the payer was committed or undone in the child: the parent is told whose the payment is, and undoes nothing for it", () => {
    for (const payer of [visitOf(1, undefined, COMMITTED), closedOf(visitOf(1))]) {
      const again = visitOf(2, 1);
      const moved = withKeptOwners([again], [payer, again]);
      const [entry] = moved;
      if (entry === undefined) throw new Error("not moved");

      expect(entry.effects?.keyed[0]?.keptBy).toMatchObject({
        name: "charge",
        step: "reserve-room-action",
        visitNumber: 1,
      });
      expect(ownerIn(moved, entry)).toBe(1);
      expect(onlyReplayed(entry, moved)).toHaveLength(1);
      // one level further up nothing is lost
      expect(withKeptOwners(moved, moved)).toEqual(moved);
    }
  });

  it("the payer failed and the first later visit that has it was committed: that one is told", () => {
    const heir = visitOf(2, 1, COMMITTED);
    const again = visitOf(3, 1);
    expect(keptIn([again], [visitOf(1, undefined, FAILED), heir, again])).toEqual([2]);
  });

  it("the payer failed and stays: the first moved visit has the payment as its own, a later one names that visit", () => {
    const [heir, later] = [visitOf(2, 1), visitOf(3, 1)];
    const moved = withKeptOwners([heir, later], [visitOf(1, undefined, FAILED), heir, later]);
    expect(moved.map((entry) => ownershipIn(moved, entry))).toMatchObject([
      undefined,
      { step: { visitNumber: 2 } },
    ]);
  });

  it("the payer moves along, or left nothing: the parent finds the same as the child", () => {
    const own = visitOf(1);
    const again = visitOf(2, 1);
    const moved = withKeptOwners([own, again], [own, again]);
    expect(moved.map((entry) => ownerIn(moved, entry))).toEqual([undefined, 1]);
    expect(moved[1]?.effects?.keyed[0]?.keptBy).toBeUndefined();
    expect(moved[1]?.effects?.keyed[0]?.madeBy).toStrictEqual({ nodeId: NODE, visitNumber: 1 });
    expect(withKeptOwners([again], [again])).toEqual([again]);
    const { effects: _none, ...bare } = own;
    expect(withKeptOwners([bare], [bare])).toEqual([bare]);
  });

  it("handles kind/name mismatches, missing effects, self-madeBy, unsorted heirs, keptBy preservation, and declined-only entries", () => {
    const failed = visitOf(1, undefined, FAILED);
    const diffKind = visitOf(2, 1, {
      effects: {
        keyed: [
          { ...charge, kind: KeyedEffectKind.Call, madeBy: { nodeId: NODE, visitNumber: 1 } },
        ],
        besides: [],
      },
    });
    const diffName = visitOf(3, 1, {
      effects: {
        keyed: [{ ...charge, name: "other", madeBy: { nodeId: NODE, visitNumber: 1 } }],
        besides: [],
      },
    });
    const noEffects = visitOf(4, undefined, { effects: undefined });
    const madeByUndef = visitOf(5, undefined, {
      effects: { keyed: [{ ...charge, madeBy: undefined }], besides: [] },
    });
    const failedHeir = visitOf(6, 1, FAILED);
    const lateHeir = visitOf(8, 1);
    const earlyHeir = visitOf(7, 1);
    const asker = visitOf(9, 1);
    const entries = [
      failed,
      diffKind,
      diffName,
      noEffects,
      madeByUndef,
      failedHeir,
      lateHeir,
      earlyHeir,
      asker,
    ];

    expect(ownerIn(entries, earlyHeir)).toBeUndefined();
    expect(ownerIn(entries, lateHeir)).toBe(7);
    expect(ownerIn(entries, asker)).toBe(7);
    expect(ownerIn(entries, visitOf(7, 1, { key: "other-v-7", sequence: 8 }))).toBe(7);
    const sameSeqOther = visitOf(10, 1, { key: "same-seq-other", sequence: 10 });
    const sameSeqSelf = visitOf(11, 1, { key: "same-seq-self", sequence: 10 });
    expect(ownerIn([failed, sameSeqOther, sameSeqSelf], sameSeqSelf)).toBeUndefined();

    const mixedHeir = visitOf(12, 1, {
      effects: {
        keyed: [
          { ...charge, name: "unrelated" },
          { ...charge, madeBy: { nodeId: NODE, visitNumber: 1 } },
        ],
        besides: [],
      },
    });
    const afterMixed = visitOf(13, 1);
    expect(ownerIn([failed, mixedHeir, afterMixed], afterMixed)).toBe(12);

    const selfMade = visitOf(1, 1);
    expect(ownershipIn([selfMade], selfMade)).toMatchObject({ isUnsure: true });

    const withKept: CompensationEntry = {
      ...visitOf(2, 1),
      effects: {
        keyed: [
          {
            ...charge,
            madeBy: { nodeId: NODE, visitNumber: 1 },
            keptBy: { name: "charge", step: NODE, visitNumber: 1 },
          },
        ],
        besides: [],
      },
    };
    expect(withKeptOwners([withKept], [visitOf(1), withKept])).toStrictEqual([withKept]);

    const declinedOnly = visitOf(2, 1, {
      effects: {
        keyed: [{ ...charge, madeBy: { nodeId: NODE, visitNumber: 1 }, isDeclined: true }],
        besides: [],
      },
    });
    expect(onlyReplayed(declinedOnly, [visitOf(1), declinedOnly])).toBeUndefined();
    const declinedAndReplayed = visitOf(2, 1, {
      effects: {
        keyed: [
          { ...charge, madeBy: { nodeId: NODE, visitNumber: 1 } },
          {
            ...charge,
            name: "declined",
            madeBy: { nodeId: NODE, visitNumber: 1 },
            isDeclined: true,
          },
        ],
        besides: [],
      },
    });
    expect(onlyReplayed(declinedAndReplayed, [visitOf(1), declinedAndReplayed])).toHaveLength(1);
  });
});

describe("undo-asks, undo-choice, undo-left, undo-marks, undo-person, undo-verdict units", () => {
  const lease = {
    scopeKey: "acme/root-1",
    tenantId: "acme",
    leaseExecutionId: "root-1",
    token: 3,
    holderInstanceId: "inst-1",
  };
  const execution = {
    executionId: "root-1",
    threadId: "t-1",
    ownerId: "owner-1",
    tenant: { tenantId: "acme" },
    workflow: { name: "wf", version: "1.0.0", startedVersion: "1.0.0" },
    lease,
  };
  const frame = asFixture<Parameters<typeof markedFor>[0]["frame"]>({
    execution,
    step: {
      nodeId: NODE,
      visitNumber: 1,
      idempotencyKey: "root-1:reserve:1",
      component: { name: NODE, kind: ComponentKind.Action },
    },
  });

  it("askedFor guards missing stores, handles isLeft, and distinguishes hand-over from other errors", async () => {
    const entry = visitOf(1);
    const signal = new AbortController();
    const baseAsks = {
      isWholeRoot: () => Promise.resolve(false),
      isEnding: true,
      covers: () => true,
      entries: () => [entry],
      isLeft: false,
    };

    const siteArg = asFixture<Parameters<typeof askedFor>[0]["site"]>({
      execution: { signal: signal.signal },
    });
    expect(
      await askedFor({ site: siteArg, frame, entry }, { ...baseAsks, stores: undefined }),
    ).toStrictEqual({});

    const leftMark = vi.fn((_key: unknown, _request: unknown) =>
      Promise.resolve({ mark: UndoMark.Marked }),
    );
    expect(
      await askedFor(
        { site: siteArg, frame, entry },
        {
          ...baseAsks,
          isLeft: true,
          stores: asFixture<EffectStores>({ fencedEffects: { markUndoBegun: leftMark } }),
        },
      ),
    ).toStrictEqual({});
    expect(leftMark).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ isHeld: true }),
    );
    expect(leftMark.mock.calls[0]?.[1]).not.toHaveProperty("isWholeExecution");

    const boom = new Error("store down");
    await expect(
      askedFor(
        { site: siteArg, frame, entry },
        {
          ...baseAsks,
          stores: asFixture<EffectStores>({
            fencedEffects: { markUndoBegun: () => Promise.reject(boom) },
          }),
        },
      ),
    ).rejects.toBe(boom);

    const lost = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    const recordHandOver = vi.fn();
    signal.abort(lost);
    await expect(
      askedFor(
        {
          site: siteArg,
          frame: asFixture<FrameSpec>({
            ...frame,
            execution: { ...execution, lease: { ...lease, recordHandOver } },
          }),
          entry,
        },
        {
          ...baseAsks,
          stores: asFixture<EffectStores>({
            fencedEffects: {
              markUndoBegun: () => Promise.reject(new Error("aborted")),
            },
          }),
        },
      ),
    ).rejects.toBe(lost);
    expect(recordHandOver).toHaveBeenCalledWith(
      expect.objectContaining({ error: lost, site: HandOverSite.Compensation }),
    );
  });

  it("undoChoiceOf matches all input slots, ignores settled entries, reasons settled replayed entries, checks isForPerson, and skips only open status", () => {
    const withInputs = (key: string, v1: string, v2: string): CompensationEntry =>
      entryOf(key, {
        input: asFixture<CompensationEntry["input"]>({
          a: { slot: "A", valueId: v1, value: {} },
          b: { slot: "B", valueId: v2, value: {} },
        }),
      });
    const full = withInputs("full", "1", "9");
    const partial = withInputs("partial", "1", "2");
    expect(
      undoChoiceOf(
        [full, partial],
        UNDO,
        asFixture<Parameters<typeof undoChoiceOf>[2]>({
          A: { valueId: "1" },
          B: { valueId: "9" },
        }),
      )?.about.key,
    ).toBe("full");
    expect(undoChoiceOf([full, partial], UNDO, {})?.about.key).toBe("partial");

    const settledForeign = visitOf(1, undefined, {
      undoSkipped: { own: [], others: [{ name: "c", executionId: "e" }] },
    });
    const activeForeign = visitOf(2, undefined, {
      foreign: { own: [], others: [{ name: "d", executionId: "e" }] },
    });
    expect(undoChoiceOf([settledForeign, activeForeign], UNDO, {})?.notOwn?.own).toStrictEqual([]);

    const emptyForeign = visitOf(3, undefined, {
      foreign: { own: [], others: [] },
    });
    expect(undoChoiceOf([emptyForeign, activeForeign], UNDO, {})?.notOwn?.own).toStrictEqual([
      emptyForeign.action,
    ]);

    const replayed = visitOf(2, 1);
    const decided = undoChoiceOf([settledForeign, replayed], UNDO, {});
    expect(decided?.isDecided).toBe(true);
    expect(decided?.notOwn).toStrictEqual({
      own: [],
      others: [],
      otherSteps: [
        { name: "charge", undo: UNDO, step: NODE, visitNumber: 1, itemIndex: undefined },
      ],
    });

    const mixed = { own: ["a"], others: [{ name: "b", executionId: "e" }] };
    const base = { about: visitOf(1), entries: [visitOf(1)] };
    expect(isForPerson(base)).toBe(false);
    expect(isForPerson({ ...base, notOwn: mixed, isDecided: true })).toBe(false);
    expect(isForPerson({ ...base, notOwn: mixed })).toBe(true);
    expect(isForPerson({ ...base, notOwn: { own: [], others: mixed.others } })).toBe(false);

    const skipped = skippedEntries([visitOf(1), closedOf(visitOf(2))], mixed);
    expect(skipped.map((one) => one.status)).toStrictEqual([
      CompensationEntryStatus.Committed,
      CompensationEntryStatus.Closed,
    ]);
  });

  it("leftEntryOf and keptAsLeft guard missing effects/trees and persist valid foreign data", async () => {
    const findByIdInTree = vi.fn<() => Promise<ExecutionTreeValue | undefined>>(() =>
      Promise.resolve(undefined),
    );
    const saveIfAbsentInTree = vi.fn(() => Promise.resolve(true));
    const trees = asFixture<
      NonNullable<NonNullable<Parameters<typeof leftEntryOf>[0]["parts"]>["trees"]>
    >({
      findByIdInTree,
      saveIfAbsentInTree,
    });
    const tree = { tenantId: "acme", rootExecutionId: "root-1" };

    expect(
      await leftEntryOf({ tree, parts: { trees } }, visitOf(1, undefined, { effects: undefined })),
    ).toBeUndefined();
    expect(findByIdInTree).not.toHaveBeenCalled();
    expect(await leftEntryOf({ tree, parts: undefined }, visitOf(1))).toBeUndefined();
    expect(await leftEntryOf({ tree, parts: { trees } }, visitOf(1))).toBeUndefined();

    const stored = { own: ["x"], others: [{ name: "y", executionId: "e-2" }] };
    findByIdInTree.mockResolvedValueOnce(asFixture(stored));
    expect(await leftEntryOf({ tree, parts: { trees } }, visitOf(1))).toStrictEqual({
      ...visitOf(1),
      foreign: stored,
    });

    const longEffects = { own: ["x".repeat(300)], others: [] };
    const kept = await keptAsLeft({ tree, parts: { trees } }, visitOf(1), longEffects);
    expect(kept.foreign.own[0]?.length).toBeLessThan(300);
    expect(saveIfAbsentInTree).toHaveBeenCalledOnce();
    expect(await keptAsLeft({ tree, parts: undefined }, visitOf(1), stored)).toStrictEqual({
      ...visitOf(1),
      foreign: stored,
    });
    expect(
      await keptAsLeft({ tree, parts: { trees: undefined } }, visitOf(1), stored),
    ).toStrictEqual({
      ...visitOf(1),
      foreign: stored,
    });
  });

  it("markedFor forwards key metadata, handles missing lease, preserves AlreadyBegun, and resolves OtherOwner call retries", async () => {
    const effect: KeyedEffect = {
      ...charge,
      previousBusinessKey: "old-bk",
      businessKeyHash: "hash-1",
      expiresAt: "2026-01-01T00:00:00.000Z",
    };
    const markWrite = vi.fn<
      (
        key: unknown,
        request: unknown,
      ) => Promise<{ mark: UndoMark.AlreadyBegun; begunBy: string } | { mark: UndoMark.Marked }>
    >(() => Promise.resolve({ mark: UndoMark.AlreadyBegun, begunBy: "b-1" }));
    const site = {
      stores: asFixture<Parameters<typeof markedFor>[0]["stores"]>({
        fencedEffects: { markUndoBegun: markWrite },
        outboundCalls: {},
      }),
      frame,
      entry: visitOf(1),
    };

    expect(
      await markedFor(
        {
          ...site,
          frame: asFixture<FrameSpec>({ ...frame, execution: { ...execution, lease: undefined } }),
        },
        effect,
        {},
      ),
    ).toBeUndefined();
    expect(markWrite).not.toHaveBeenCalled();

    expect(await markedFor(site, effect, {})).toStrictEqual({
      mark: UndoMark.AlreadyBegun,
      begunBy: "b-1",
    });
    expect(markWrite.mock.calls[0]?.[0]).toMatchObject({
      holderInstanceId: "inst-1",
      previousBusinessKey: "old-bk",
      businessKeyHash: "hash-1",
      expiresAt: new Date("2026-01-01T00:00:00.000Z"),
      ownerId: "owner-1",
      isCompensation: true,
      origin: { executionId: "root-1", nodeId: NODE, visitNumber: 1 },
    });

    const bareFrame = asFixture<FrameSpec>({
      ...frame,
      execution: {
        ...execution,
        ownerId: undefined,
        lease: { ...lease, holderInstanceId: undefined },
      },
    });
    const bareEffect: KeyedEffect = {
      ...charge,
      previousBusinessKey: undefined,
      businessKeyHash: undefined,
      expiresAt: null,
    };
    markWrite.mockResolvedValueOnce(asFixture({ mark: UndoMark.Marked, extra: "stripped" }));
    expect(await markedFor({ ...site, frame: bareFrame }, bareEffect, {})).toStrictEqual({
      mark: UndoMark.Marked,
    });
    const bareKey = markWrite.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(bareKey).not.toHaveProperty("holderInstanceId");
    expect(bareKey).not.toHaveProperty("previousBusinessKey");
    expect(bareKey).not.toHaveProperty("businessKeyHash");
    expect(bareKey).not.toHaveProperty("ownerId");
    expect(bareKey.expiresAt).toBeNull();

    const callEffect: KeyedEffect = { ...charge, kind: KeyedEffectKind.Call };
    const markCall = vi.fn();
    const findByKey = vi.fn();
    const callSite = {
      ...site,
      stores: asFixture<Parameters<typeof markedFor>[0]["stores"]>({
        fencedEffects: {},
        outboundCalls: { markUndoBegun: markCall, findByKey },
      }),
    };

    markCall.mockResolvedValueOnce({ mark: UndoMark.OtherOwner });
    findByKey.mockResolvedValueOnce(undefined);
    expect(await markedFor(callSite, callEffect, {})).toStrictEqual({ mark: UndoMark.Missing });

    markCall.mockResolvedValueOnce({ mark: UndoMark.OtherOwner });
    findByKey.mockResolvedValueOnce({
      attempt: 2,
      attemptOwner: mintedOwner({ executionId: "other-exec", nodeId: "p", visitNumber: 1 }),
    });
    expect(await markedFor(callSite, callEffect, {})).toStrictEqual({
      mark: UndoMark.OtherOwner,
      executionId: "other-exec",
    });

    const ownAttempt = mintedOwner({ executionId: "root-1", nodeId: "p", visitNumber: 1 });
    markCall.mockReset();
    findByKey.mockReset();
    markCall
      .mockResolvedValueOnce({ mark: UndoMark.OtherOwner })
      .mockResolvedValueOnce({ mark: UndoMark.Marked });
    findByKey.mockResolvedValue({ attempt: 2, attemptOwner: ownAttempt });
    expect(await markedFor(callSite, callEffect, {})).toStrictEqual({ mark: UndoMark.Marked });
    expect(markCall).toHaveBeenCalledTimes(2);

    markCall.mockReset();
    markCall
      .mockResolvedValueOnce({ mark: UndoMark.OtherOwner })
      .mockResolvedValueOnce({ mark: UndoMark.OtherOwner })
      .mockResolvedValueOnce({ mark: UndoMark.OtherOwner });
    findByKey.mockResolvedValue({ attempt: 2, attemptOwner: ownAttempt });
    expect(await markedFor(callSite, callEffect, {})).toStrictEqual({ mark: UndoMark.OtherOwner });
    expect(markCall).toHaveBeenCalledTimes(3);
  });

  it("heldForPerson guards missing notOwn, stores, effects, and undoSkipped", async () => {
    const entry = visitOf(1);
    const markUndoBegun = vi.fn((_key: unknown, _request: unknown) =>
      Promise.resolve({ mark: UndoMark.Marked }),
    );
    const tree = { tenantId: "acme", rootExecutionId: "root-1" };
    const site = {
      frame,
      tree,
      parts: asFixture<Parameters<typeof heldForPerson>[1]["parts"]>({
        effects: { fencedEffects: { markUndoBegun } },
      }),
      all: [entry],
    };

    await heldForPerson({ about: entry, entries: [entry] }, site);
    expect(markUndoBegun).not.toHaveBeenCalled();

    const skipped = visitOf(1, undefined, { undoSkipped: { own: [], others: [] } });
    await expect(
      heldForPerson(
        {
          about: skipped,
          entries: [skipped],
          notOwn: { own: [], others: [{ name: "c", executionId: "e" }] },
        },
        { ...site, all: [skipped] },
      ),
    ).rejects.toThrow();
    expect(markUndoBegun).not.toHaveBeenCalled();

    const active = visitOf(2);
    const foreign = { own: ["c"], others: [{ name: "d", executionId: "e" }] };
    await expect(
      heldForPerson(
        { about: active, entries: [active], notOwn: foreign },
        { ...site, all: [active] },
      ),
    ).rejects.toThrow();
    expect(markUndoBegun).toHaveBeenCalledOnce();
    expect(markUndoBegun.mock.calls[0]?.[1]).toMatchObject({ isHeld: true });

    await expect(
      heldForPerson(
        { about: active, entries: [active], notOwn: foreign },
        { ...site, parts: undefined, all: [active] },
      ),
    ).rejects.toBeInstanceOf(EffectOutcomeUnknownError);
    await expect(
      heldForPerson(
        { about: active, entries: [active], notOwn: foreign },
        {
          ...site,
          parts: asFixture<NonNullable<Parameters<typeof heldForPerson>[1]["parts"]>>({
            effects: undefined,
          }),
          all: [active],
        },
      ),
    ).rejects.toBeInstanceOf(EffectOutcomeUnknownError);
  });

  it("undoVerdictOf and markedAsLeft handle empty, AlreadyBegun, OtherOwner, Pending, declined, and unsure effects", async () => {
    const entry = visitOf(1);
    const otherEntry = visitOf(2, undefined, { compensator: "other-undo" });
    const markUndoBegun = vi.fn();
    const isWholeRoot = vi.fn(() => Promise.resolve(false));
    const entriesFn = vi.fn(() => [entry, otherEntry]);
    const baseSite = {
      stores: asFixture<Parameters<typeof undoVerdictOf>[0]["stores"]>({
        fencedEffects: { markUndoBegun },
      }),
      frame,
      entry,
      compensator: UNDO,
      isWholeRoot,
      isEnding: false,
      covers: () => false,
      entries: entriesFn,
    };

    expect(await undoVerdictOf({ ...baseSite, effects: { keyed: [], besides: [] } })).toStrictEqual(
      {},
    );
    expect(isWholeRoot).not.toHaveBeenCalled();

    markUndoBegun.mockResolvedValueOnce({
      mark: UndoMark.AlreadyBegun,
      begunBy: undoerOf(entry.key),
    });
    expect(
      await undoVerdictOf({ ...baseSite, effects: { keyed: [charge], besides: [] } }),
    ).toStrictEqual({
      skipped: {
        otherSteps: [
          { name: "charge", undo: UNDO, step: NODE, visitNumber: 1, itemIndex: undefined },
        ],
        others: [],
      },
    });

    markUndoBegun.mockResolvedValueOnce({
      mark: UndoMark.AlreadyBegun,
      begunBy: undoerOf(otherEntry.key),
    });
    expect(
      await undoVerdictOf({ ...baseSite, effects: { keyed: [charge], besides: [] } }),
    ).toStrictEqual({
      left: {
        own: [],
        others: [],
        otherSteps: [
          { name: "charge", undo: "other-undo", step: NODE, visitNumber: 2, itemIndex: undefined },
        ],
        reliedOn: undefined,
        expired: undefined,
        pending: undefined,
      },
    });

    markUndoBegun.mockResolvedValueOnce({ mark: UndoMark.AlreadyBegun, begunBy: "unknown" });
    expect(
      await undoVerdictOf({ ...baseSite, effects: { keyed: [charge], besides: [] } }),
    ).toMatchObject({ left: { otherSteps: [{ name: "charge" }] } });

    const findByKey = vi.fn();
    const callMark = vi.fn();
    const callSite = {
      ...baseSite,
      stores: asFixture<Parameters<typeof undoVerdictOf>[0]["stores"]>({
        fencedEffects: { markUndoBegun },
        outboundCalls: { markUndoBegun: callMark, findByKey },
      }),
    };
    const callCharge: KeyedEffect = { ...charge, kind: KeyedEffectKind.Call };
    callMark.mockResolvedValueOnce({ mark: UndoMark.OtherOwner });
    findByKey.mockResolvedValueOnce({
      attempt: 2,
      attemptOwner: mintedOwner({ executionId: "e-2", nodeId: "p", visitNumber: 1 }),
    });
    expect(
      await undoVerdictOf({ ...callSite, effects: { keyed: [callCharge], besides: [] } }),
    ).toStrictEqual({
      skipped: { otherSteps: [], others: [{ name: "charge", executionId: "e-2" }] },
    });

    markUndoBegun.mockResolvedValueOnce({ mark: UndoMark.Pending });
    expect(
      await undoVerdictOf({ ...baseSite, effects: { keyed: [charge], besides: [] } }),
    ).toMatchObject({ left: { own: ["charge"], pending: ["charge"] } });

    const declined = { ...charge, name: "declined", isDeclined: true as const };
    markUndoBegun.mockResolvedValueOnce({ mark: UndoMark.Marked });
    callMark.mockResolvedValueOnce({ mark: UndoMark.OtherOwner });
    findByKey.mockResolvedValueOnce({
      attempt: 2,
      attemptOwner: mintedOwner({ executionId: "e-2", nodeId: "p", visitNumber: 1 }),
    });
    expect(
      await undoVerdictOf({ ...callSite, effects: { keyed: [declined, callCharge], besides: [] } }),
    ).toStrictEqual({
      skipped: { otherSteps: [], others: [{ name: "charge", executionId: "e-2" }] },
    });

    callMark.mockResolvedValueOnce({ mark: UndoMark.OtherOwner });
    findByKey.mockResolvedValueOnce({
      attempt: 2,
      attemptOwner: mintedOwner({ executionId: "e-2", nodeId: "p", visitNumber: 1 }),
    });
    markUndoBegun.mockResolvedValueOnce({ mark: UndoMark.Marked });
    await undoVerdictOf({
      ...callSite,
      effects: { keyed: [callCharge, { ...charge, name: "second" }], besides: [] },
    });
    expect(markUndoBegun.mock.calls.at(-1)?.[1]).toMatchObject({ isHeld: true });

    markUndoBegun.mockResolvedValueOnce({ mark: UndoMark.Missing });
    callMark.mockResolvedValueOnce({ mark: UndoMark.OtherOwner });
    findByKey.mockResolvedValueOnce({
      attempt: 2,
      attemptOwner: mintedOwner({ executionId: "e-2", nodeId: "p", visitNumber: 1 }),
    });
    expect(
      await undoVerdictOf({ ...callSite, effects: { keyed: [declined, callCharge], besides: [] } }),
    ).toStrictEqual({
      skipped: { otherSteps: [], others: [{ name: "charge", executionId: "e-2" }] },
    });

    expect(
      await undoVerdictOf({
        ...baseSite,
        frame: asFixture<FrameSpec>({ ...frame, execution: { ...execution, lease: undefined } }),
        effects: { keyed: [charge], besides: [] },
      }),
    ).toStrictEqual({});

    // OtherOwner without executionId (MAX_LOOKS exhausted) must block (left, not skipped)
    const ownAttempt = mintedOwner({ executionId: "root-1", nodeId: "p", visitNumber: 1 });
    callMark
      .mockResolvedValueOnce({ mark: UndoMark.OtherOwner })
      .mockResolvedValueOnce({ mark: UndoMark.OtherOwner })
      .mockResolvedValueOnce({ mark: UndoMark.OtherOwner });
    findByKey.mockResolvedValue({ attempt: 2, attemptOwner: ownAttempt });
    expect(
      await undoVerdictOf({ ...callSite, effects: { keyed: [callCharge], besides: [] } }),
    ).toStrictEqual({
      left: {
        own: [],
        others: [{ name: "charge" }],
        otherSteps: undefined,
        reliedOn: undefined,
        expired: undefined,
        pending: undefined,
      },
    });

    // Declined effect with madeBy pointing to an unknown visit must NOT run ownerOf
    markUndoBegun.mockResolvedValueOnce({ mark: UndoMark.Marked });
    const declinedWithMaker = {
      ...charge,
      name: "declined-made",
      isDeclined: true as const,
      madeBy: { nodeId: NODE, visitNumber: 9 },
    };
    expect(
      await undoVerdictOf({ ...baseSite, effects: { keyed: [declinedWithMaker], besides: [] } }),
    ).toStrictEqual({});

    // Non-declined effect with madeBy pointing to a known visit skips as otherSteps
    const replayedEntry = visitOf(2, 1);
    const replayedVerdict = await undoVerdictOf({
      ...baseSite,
      entry: replayedEntry,
      entries: () => [entry, replayedEntry],
      effects: { keyed: [{ ...charge, madeBy: { nodeId: NODE, visitNumber: 1 } }], besides: [] },
    });
    expect(replayedVerdict).toMatchObject({
      skipped: { otherSteps: [{ name: "charge", step: NODE, visitNumber: 1 }] },
    });

    markUndoBegun.mockReset();
    markUndoBegun.mockResolvedValue({ mark: UndoMark.Marked });
    const replayed = visitOf(2, 1);
    await markedAsLeft(
      { stores: baseSite.stores, frame, entry: replayed, entries: [entry, replayed] },
      {
        keyed: [
          declined,
          { ...charge, madeBy: { nodeId: NODE, visitNumber: 1 } },
          { ...charge, name: "unsure", madeBy: { nodeId: NODE, visitNumber: 9 } },
          { ...charge, name: "own" },
        ],
        besides: [],
      },
    );
    expect(markUndoBegun).toHaveBeenCalledTimes(2);
    expect(markUndoBegun.mock.calls.map(([k]) => (k as { name: string }).name)).toStrictEqual([
      "unsure",
      "own",
    ]);
    expect(markUndoBegun.mock.calls[0]?.[1]).toStrictEqual({
      isHeld: true,
      maker: "root-1",
      by: undoerOf(replayed.key),
    });
  });
});
