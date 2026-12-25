/** #1850 — the effects of unknown outcome a tree is held for: kept once, bounded, and told by a hold before a lift counts. */
import { describe, expect, it } from "vitest";
import {
  areEffectsTold,
  keepUnknownEffects,
  markEffectsTold,
  namedEffects,
  UNKNOWN_EFFECTS_MAX,
  unknownEffectsOf,
} from "../../../src/flow/runtime/compensation/unknown-effects.js";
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
  });
});
