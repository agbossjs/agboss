/** #1850 — the effects of unknown outcome a tree is held for: kept once, bounded, and told by a hold before a lift counts. */
import { describe, expect, it, vi } from "vitest";
import {
  areEffectsTold,
  isSame,
  isToSettle,
  keepUnknownEffects,
  markEffectsTold,
  namedEffects,
  shownEffect,
  unacknowledgedEffects,
  UNKNOWN_EFFECTS_MAX,
  unknownEffectsOf,
} from "../../../src/flow/runtime/compensation/unknown-effects.js";
import { mixedText } from "../../../src/flow/runtime/compensation/foreign-effects.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";

const placeOf = () => ({
  trees: new InMemoryExecutionTreeRepository(new InMemoryDatabase()),
  tree: { tenantId: "acme", rootExecutionId: "root-1" },
});
const PAY = { name: "pay-action", executionId: "child-1" };
const MAIL = { name: "mail-action", callId: "call-1" };

describe("#1850: the unknown effects of a tree", () => {
  it("none kept: none, no list, and no hold to acknowledge", async () => {
    const at = placeOf();
    await markEffectsTold(at);
    expect(await unknownEffectsOf(at)).toEqual({ effects: [], count: 0 });
    expect(await areEffectsTold(at, 0)).toBe(false);
  });

  it("a lost execution found again: what was named is not named twice", async () => {
    const at = placeOf();
    await keepUnknownEffects(at, "child-1", [PAY]);
    await keepUnknownEffects(at, "child-2", [MAIL]);
    await keepUnknownEffects(at, "child-1", [PAY]);
    expect(await unknownEffectsOf(at)).toEqual({ effects: [PAY, MAIL], count: 2 });
  });

  it("more of the same execution: added to what was named, never dropped", async () => {
    const at = placeOf();
    await keepUnknownEffects(at, "child-1", [PAY]);
    await markEffectsTold(at);
    await keepUnknownEffects(at, "child-1", [PAY, PAY, MAIL]);
    const { effects, count } = await unknownEffectsOf(at);
    expect(effects).toEqual([PAY, PAY, MAIL]);
    // what is new was not told by the hold before it
    expect(await areEffectsTold(at, count)).toBe(false);
  });

  it("another visit of a step already named: named too; without its step it is taken for the one that is named", async () => {
    const at = placeOf();
    const [first, second] = [1, 2].map((visit) => ({
      ...PAY,
      step: `pay-action:${String(visit)}`,
    }));
    if (first === undefined || second === undefined) throw new Error("two visits");
    await keepUnknownEffects(at, "child-1", [first]);
    await keepUnknownEffects(at, "child-1", [second]);
    await keepUnknownEffects(at, "child-1", [PAY]);
    expect((await unknownEffectsOf(at)).effects).toEqual([first, second]);
  });

  it("a loss with a number is known by that number only; one without is of a loss that is named", async () => {
    const at = placeOf();
    expect(await keepUnknownEffects(at, "child-1", [PAY])).toBe(true);
    expect(await keepUnknownEffects(at, "child-1", [{ ...PAY, run: 1 }])).toBe(true);
    expect(await keepUnknownEffects(at, "child-1", [{ ...PAY, run: 1 }])).toBe(false);
    expect(await keepUnknownEffects(at, "child-1", [{ ...PAY, run: 2 }])).toBe(true);
    expect(await keepUnknownEffects(at, "child-1", [PAY])).toBe(false);
  });

  it("two instances that keep at the same time: no list is lost", async () => {
    const at = placeOf();
    await Promise.all([
      keepUnknownEffects(at, "child-1", [PAY]),
      keepUnknownEffects(at, "child-2", [MAIL]),
    ]);
    const { effects, count } = await unknownEffectsOf(at);
    expect(count).toBe(2);
    expect(effects).toEqual(expect.arrayContaining([PAY, MAIL]));
  });

  it("more than one list holds: in as many lists as they need, every one named, and once", async () => {
    const at = placeOf();
    const effects = Array.from({ length: 45 }, (_, place) => ({ name: `pay-${String(place)}` }));
    await keepUnknownEffects(at, "child-1", effects);
    await keepUnknownEffects(at, "child-1", effects);
    expect(await unknownEffectsOf(at)).toEqual({ effects, count: 3 });
  });

  it("a list is bounded in number, a name and an id in length", async () => {
    const at = placeOf();
    const long = { name: "n".repeat(500), executionId: "e".repeat(500), callId: "c".repeat(500) };
    await keepUnknownEffects(
      at,
      "child-1",
      Array.from({ length: 50 }, () => long),
    );
    const { effects, count } = await unknownEffectsOf(at);
    expect(effects).toHaveLength(50);
    expect(count).toBe(Math.ceil(50 / UNKNOWN_EFFECTS_MAX));
    expect(effects[0]).toEqual({
      name: "n".repeat(200),
      executionId: "e".repeat(200),
      callId: "c".repeat(200),
    });
  });

  it("a hold tells the lists there are: one kept after it is not acknowledged by its lift", async () => {
    const at = placeOf();
    await keepUnknownEffects(at, "child-1", [PAY]);
    expect(await areEffectsTold(at, 1)).toBe(false);
    await markEffectsTold(at);
    expect(await areEffectsTold(at, 1)).toBe(true);
    await keepUnknownEffects(at, "child-2", [MAIL]);
    expect(await areEffectsTold(at, 2)).toBe(false);
  });

  it("named in one line", () => {
    expect(namedEffects([PAY, MAIL])).toBe("pay-action of child-1, mail-action (call call-1)");
    const mixed = { own: [], others: [{ name: "charge", executionId: "e-1" }] };
    expect(
      namedEffects([
        {
          name: "pay-action",
          step: "pay-action:1",
          timesAsked: 2,
          mixed,
        },
      ]),
    ).toBe(`pay-action (step pay-action:1) (asked again: 2) (${mixedText(mixed)})`);
  });

  it("isToSettle requires a callId and neither needsUndoByHand nor mixed", () => {
    const mixed = { own: [], others: [{ name: "charge", executionId: "e-1" }] };
    expect(isToSettle({ name: "pay", callId: "c-1" })).toBe(true);
    expect(isToSettle({ name: "pay" })).toBe(false);
    expect(isToSettle({ name: "pay", callId: "c-1", needsUndoByHand: true })).toBe(false);
    expect(isToSettle({ name: "pay", callId: "c-1", mixed })).toBe(false);
  });

  it("shownEffect preserves only present public fields and drops internal fields", () => {
    expect(shownEffect({ name: "pay", run: 1, undoOf: "u-1", isAskable: true })).toStrictEqual({
      name: "pay",
    });
    const mixed = { own: [], others: [{ name: "charge", executionId: "e-1" }] };
    expect(
      shownEffect({
        name: "pay",
        executionId: "e-1",
        step: "pay:1",
        callId: "c-1",
        needsUndoByHand: true,
        mixed,
        run: 1,
        undoOf: "u-1",
        isAskable: true,
      }),
    ).toStrictEqual({
      name: "pay",
      executionId: "e-1",
      step: "pay:1",
      callId: "c-1",
      needsUndoByHand: true,
      mixed,
    });
  });

  it("validates stored effect lists and individual fields strictly at the store boundary", async () => {
    const at = placeOf();
    await at.trees.saveIfAbsentInTree(at.tree, "@agboss/effects-unknown/0", null);
    await at.trees.saveIfAbsentInTree(at.tree, "@agboss/effects-unknown/1", {
      effects: "not-an-array",
    });
    const validMixed = { own: ["pay"], others: [{ name: "charge", executionId: "e-2" }] };
    await at.trees.saveIfAbsentInTree(at.tree, "@agboss/effects-unknown/2", {
      of: "child-1",
      effects: [
        null,
        { executionId: "missing-name" },
        {
          name: "bad-fields",
          executionId: 123,
          step: 456,
          callId: 789,
          run: "1",
          mixed: "invalid",
          undoOf: 42,
          needsUndoByHand: false,
          isAskable: false,
        },
        {
          name: "good-fields",
          executionId: "e-1",
          step: "good:1",
          callId: "c-1",
          run: 2,
          mixed: validMixed,
          undoOf: "u-1",
          needsUndoByHand: true,
          isAskable: true,
        },
        {
          name: "good-fields",
          executionId: "e-1",
          step: "good:1",
          callId: "c-1",
          run: 3,
          mixed: validMixed,
          undoOf: "u-1",
          needsUndoByHand: true,
          isAskable: true,
        },
        { name: "bad-run", run: "1" },
        { name: "bad-run", run: "1" },
      ],
    });
    expect(await unknownEffectsOf(at)).toStrictEqual({
      count: 3,
      effects: [
        { name: "bad-fields" },
        {
          name: "good-fields",
          executionId: "e-1",
          step: "good:1",
          callId: "c-1",
          mixed: validMixed,
          undoOf: "u-1",
          needsUndoByHand: true,
          isAskable: true,
        },
        { name: "bad-run" },
        { name: "bad-run" },
      ],
    });
  });

  it("deduplicates told effects by key only when run is defined", async () => {
    const at = placeOf();
    await keepUnknownEffects(at, "child-1", [
      PAY,
      PAY,
      { ...PAY, run: 1 },
      { ...PAY, run: 2 },
      { ...MAIL, run: 1 },
    ]);
    expect((await unknownEffectsOf(at)).effects).toStrictEqual([
      PAY,
      PAY,
      { name: "pay-action", executionId: "child-1" },
      { name: "mail-action", callId: "call-1" },
    ]);
  });

  it("isSame checks name, executionId, callId, needsUndoByHand, run, mixed, and step", () => {
    const base = { name: "pay", executionId: "e-1", callId: "c-1", step: "pay:1", run: 1 };
    const mixed = { own: [], others: [{ name: "charge", executionId: "e-2" }] };
    expect(isSame(base, { ...base })).toBe(true);
    expect(isSame(base, { ...base, name: "other" })).toBe(false);
    expect(isSame(base, { ...base, executionId: "e-2" })).toBe(false);
    expect(isSame(base, { ...base, callId: "c-2" })).toBe(false);
    expect(isSame(base, { ...base, needsUndoByHand: true })).toBe(false);
    expect(isSame(base, { ...base, run: undefined })).toBe(true);
    expect(isSame({ ...base, run: undefined }, base)).toBe(false);
    expect(isSame(base, { ...base, run: 2 })).toBe(false);
    expect(isSame(base, { ...base, mixed })).toBe(false);
    expect(isSame({ ...base, step: undefined }, base)).toBe(true);
    expect(isSame(base, { ...base, step: "pay:2" })).toBe(false);
  });

  it("newIn does not drop the last known effect when an incoming effect does not match", async () => {
    const at = placeOf();
    const other = { name: "other-action", executionId: "child-1" };
    await keepUnknownEffects(at, "child-1", [PAY, MAIL]);
    await keepUnknownEffects(at, "child-1", [other, MAIL]);
    expect((await unknownEffectsOf(at)).effects).toStrictEqual([PAY, MAIL, other]);
  });

  it("keepUnknownEffects preserves optional fields, ignores malformed/other lists, and stores told=true", async () => {
    const at = placeOf();
    await at.trees.saveIfAbsentInTree(at.tree, "@agboss/effects-unknown/0", null);
    await at.trees.saveIfAbsentInTree(at.tree, "@agboss/effects-unknown/1", {
      of: "child-2",
      effects: [PAY],
    });
    const askable = { ...PAY, isAskable: true as const, undoOf: "u-1" };
    expect(await keepUnknownEffects(at, "child-1", [askable])).toBe(true);
    expect((await unknownEffectsOf(at)).effects).toStrictEqual([PAY, askable]);
    await markEffectsTold(at);
    expect(await at.trees.findByIdInTree(at.tree, "@agboss/effects-told/3")).toBe(true);
  });

  it("unacknowledgedEffects skips isStanding when no lists exist and honors hold state otherwise", async () => {
    const empty = placeOf();
    const isStanding = vi.fn(() => Promise.resolve(true));
    expect(await unacknowledgedEffects(empty, isStanding)).toEqual([]);
    expect(isStanding).not.toHaveBeenCalled();

    const at = placeOf();
    await keepUnknownEffects(at, "child-1", [PAY]);
    expect(await unacknowledgedEffects(at, () => Promise.resolve(false))).toEqual([PAY]);
    await markEffectsTold(at);
    expect(await unacknowledgedEffects(at, () => Promise.resolve(false))).toEqual([]);
    expect(await unacknowledgedEffects(at, () => Promise.resolve(true))).toEqual([PAY]);
  });
});
