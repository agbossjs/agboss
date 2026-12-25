/** #1621 — whose an effect is among the visits of one execution, and which charge a visit of an undo action is about. */
import { describe, expect, it, vi } from "vitest";
import { CompensationEntryStatus, type CompensationEntry } from "../../../src/flow/compensation.js";
import { KeyedEffectKind, type KeyedEffect } from "../../../src/flow/context/keyed-effects.js";
import {
  fallsWith,
  skippedEntries,
  undoChoiceOf,
} from "../../../src/flow/runtime/compensation/undo-choice.js";
import {
  fallenWith,
  onlyReplayed,
  ownerOf,
  withKeptOwners,
} from "../../../src/flow/runtime/compensation/undo-owner.js";
import { undoVerdictOf } from "../../../src/flow/runtime/compensation/undo-verdict.js";
import { otherVisitOf, UndoMark } from "../../../src/infrastructure/effect-undo.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { NO_UNDO } from "../../../src/flow/runtime/compensation/entry-status.js";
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
      given(3, { businessKey: "second" }),
      given(4, { businessKey: "second-anew", previousBusinessKey: "second" }),
    ] as const;
    expect(ownerIn(entries, entries[2])).toBeUndefined();
    expect(ownerIn(entries, entries[3])).toBe(3);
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
    const markUndoBegun = vi.fn(() => Promise.resolve({ mark: UndoMark.Marked }));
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
    expect(withKeptOwners([again], [again])).toEqual([again]);
    const { effects: _none, ...bare } = own;
    expect(withKeptOwners([bare], [bare])).toEqual([bare]);
  });
});
