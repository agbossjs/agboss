/**
 * #1468 — what the custodian's records may say of a set (publish, burn, rotate) and what a query may say of a run: the rules
 * of the replay, one defect a chain, and the figures (replacements owed, sets in force, runs a month) the replay leaves.
 */
import { describe, expect, it } from "vitest";
import {
  custodianPayloadOf,
  HoldoutCode,
  holdoutReferenceOf,
  verifyHoldoutChain,
  withoutCase,
  queriesUsedOf,
} from "../../../src/eval/holdout/index.js";
import { must } from "../../trust/support.js";
import { bundleOf, caseOf, change, lineOf, worldOf, type World } from "./support.js";

const NOW = new Date("2026-12-10T10:00:00.000Z");
const check = (world: World, lines: readonly string[]) =>
  verifyHoldoutChain(`${lines.join("\n")}\n`, world.registry, { mode: world.mode, now: NOW });
const refuse = (world: World, lines: readonly string[]) => {
  const state = check(world, lines);
  expect(state.ok).toBe(false);
  return must(state.findings[0]);
};
const ref = (digit: string) => holdoutReferenceOf(digit.repeat(64));
const item = (id: string) => ({ id, surfaceHash: `s-${id}` });
const T2 = "2026-12-02T00:00:00.000Z";
const T3 = "2026-12-03T00:00:00.000Z";

describe("#1468: the set of a suite as the custodian's records leave it", () => {
  it("publishes, then burns: one replacement owed, the burned case out, every set that held it retired", async () => {
    const world = worldOf();
    const full = bundleOf(caseOf("a"), caseOf("b"), caseOf("c"));
    await change(world, { kind: "publish", suite: "s", bundle: full });
    const [a] = full.cases;
    const planned = must(withoutCase(full, must(a).id));
    const burned = await change(world, {
      kind: "burn",
      suite: "s",
      remaining: planned.remaining,
      burnedId: must(a).id,
    });
    expect(burned.record).toMatchObject({
      kind: "burn",
      owed: 1,
      burnedId: must(a).id,
      retires: [holdoutReferenceOf(full.digest)],
    });
    const suite = must(burned.state.suites.get("s"));
    expect([...suite.sets.keys()]).toEqual([holdoutReferenceOf(planned.remaining.digest)]);
    expect(suite).toMatchObject({
      owed: 1,
      burned: [must(a).id],
      latestReference: holdoutReferenceOf(planned.remaining.digest),
    });
    expect(withoutCase(full, "h-none")).toBeUndefined();
    // the last case of a set cannot be burned: a holdout is never empty
    expect(
      withoutCase(bundleOf(caseOf("only")), must(bundleOf(caseOf("only")).cases[0]).id),
    ).toBeUndefined();
  });

  it("settles what is owed by the cases a rotation adds, never below zero, and leaves the old set in force", async () => {
    const world = worldOf();
    const full = bundleOf(caseOf("a"), caseOf("b"), caseOf("c"));
    await change(world, { kind: "publish", suite: "s", bundle: full });
    const planned = must(withoutCase(full, must(full.cases[0]).id));
    await change(world, {
      kind: "burn",
      suite: "s",
      remaining: planned.remaining,
      burnedId: must(full.cases[0]).id,
    });
    const rotated = bundleOf(
      ...planned.remaining.cases.map((one) => one.record),
      caseOf("d"),
      caseOf("e"),
    );
    const done = await change(world, { kind: "rotate", suite: "s", bundle: rotated });
    expect(done.record).toMatchObject({ kind: "rotate", owed: 0, retires: [] });
    // the set before is still in force: main pins it until a pull request pins the new one
    expect([...must(done.state.suites.get("s")).sets.keys()].sort()).toEqual(
      [holdoutReferenceOf(planned.remaining.digest), holdoutReferenceOf(rotated.digest)].sort(),
    );
  });

  it("owes what a rotation that adds fewer cases leaves, and a migration's publication changes nothing", async () => {
    const world = worldOf();
    const full = bundleOf(caseOf("a"), caseOf("b"), caseOf("c"), caseOf("d"));
    await change(world, { kind: "publish", suite: "s", bundle: full });
    let remaining = full;
    for (const one of full.cases.slice(0, 2)) {
      const planned = must(withoutCase(remaining, one.id));
      await change(world, {
        kind: "burn",
        suite: "s",
        remaining: planned.remaining,
        burnedId: one.id,
      });
      remaining = planned.remaining;
    }
    const oneMore = bundleOf(...remaining.cases.map((c) => c.record), caseOf("x"));
    expect(
      (await change(world, { kind: "rotate", suite: "s", bundle: oneMore })).record,
    ).toMatchObject({ owed: 1 });
    const migrated = bundleOf(...oneMore.cases.map((c) => ({ ...c.record, version: 2 })));
    expect(
      (await change(world, { kind: "publish", suite: "s", bundle: migrated })).record,
    ).toMatchObject({ kind: "publish", owed: 1 });
  });

  it("retires the references a rotation names, and a suite's set is its own", async () => {
    const world = worldOf();
    const one = bundleOf(caseOf("a"));
    await change(world, { kind: "publish", suite: "s", bundle: one });
    const two = bundleOf(caseOf("b"));
    const rotated = await change(world, {
      kind: "rotate",
      suite: "s",
      bundle: two,
      retires: [holdoutReferenceOf(one.digest)],
    });
    expect([...must(rotated.state.suites.get("s")).sets.keys()]).toEqual([
      holdoutReferenceOf(two.digest),
    ]);
    const other = await change(world, { kind: "publish", suite: "t", bundle: one });
    expect([...other.state.suites.keys()].sort()).toEqual(["s", "t"]);
    expect(must(other.state.suites.get("t")).sets.has(holdoutReferenceOf(one.digest))).toBe(true);
  });

  it("builds a burn only on a suite that has a set", async () => {
    const world = worldOf();
    const bundle = bundleOf(caseOf("a"), caseOf("b"));
    await world.store.writeBundle(bundle.digest, bundle.text);
    const place = {
      seq: 0,
      previousRecordId: null,
      registryGenesisHash: "g",
      signer: "f",
      timestamp: "t",
    };
    const empty = verifyHoldoutChain("", world.registry, { mode: "ssh-key", now: NOW });
    expect(() =>
      custodianPayloadOf(
        empty,
        { kind: "burn", suite: "s", reference: "r", remaining: bundle, burnedId: "h-x" },
        place,
      ),
    ).toThrow(/state-invalid/u);
  });
});

describe("#1468: a custodian record that cannot follow the state", () => {
  const first = (w: World) => lineOf(w, []);
  it.each([
    [
      "a reference that is no digest",
      { holdoutReference: "holdout:latest" },
      "the reference is not a digest-pinned reference",
    ],
    [
      "a set with no case",
      { items: [] },
      "the set is empty, or its cases are not unique and sorted",
    ],
    [
      "a set with one case twice",
      { items: [item("h-a"), item("h-a")] },
      "the set is empty, or its cases are not unique and sorted",
    ],
    [
      "a set not sorted by id",
      { items: [item("h-b"), item("h-a")] },
      "the set is empty, or its cases are not unique and sorted",
    ],
    [
      "a first record that retires",
      { retires: [ref("9")] },
      "the first record of a suite is a publication of a set",
    ],
    [
      "a first record that owes",
      { owed: 1 },
      "the first record of a suite is a publication of a set",
    ],
    [
      "a first record that burns",
      { kind: "burn", burnedId: "h-a" },
      "the first record of a suite is a publication of a set",
    ],
  ])("refuses %s", (_what, patch, message) => {
    const world = worldOf();
    expect(refuse(world, [lineOf(world, [], patch)])).toEqual({
      code: HoldoutCode.Set,
      seq: 0,
      message: `[holdout.set-invalid] ${message}`,
    });
  });

  it.each([
    [
      "the same reference published again",
      { holdoutReference: ref("1"), timestamp: T2 },
      "the reference was published before",
    ],
    [
      "a retired reference twice",
      { holdoutReference: ref("2"), retires: [ref("1"), ref("1")], timestamp: T2 },
      "a reference is retired twice",
    ],
    [
      "a record that retires its own reference",
      { holdoutReference: ref("1"), retires: [ref("1")], timestamp: T2 },
      "the reference was published before",
    ],
    [
      "a reference retired that is none in force",
      { holdoutReference: ref("2"), retires: [ref("7")], timestamp: T2 },
      "a reference retired is none in force",
    ],
    [
      "replacements owed that the kind does not leave",
      { holdoutReference: ref("2"), owed: 4, timestamp: T2 },
      "the replacements owed are not the ones the record's kind leaves",
    ],
  ])("refuses, after a publication, %s", (_what, patch, message) => {
    const world = worldOf();
    const one = first(world);
    expect(refuse(world, [one, lineOf(world, [one], patch)])).toEqual({
      code: HoldoutCode.Set,
      seq: 1,
      message: `[holdout.set-invalid] ${message}`,
    });
  });

  it("refuses a record that retires its own new reference", () => {
    const world = worldOf();
    const one = first(world);
    const two = lineOf(world, [one], {
      holdoutReference: ref("2"),
      retires: [ref("2")],
      timestamp: T2,
    });
    expect(refuse(world, [one, two]).message).toBe(
      "[holdout.set-invalid] a reference retired is none in force",
    );
  });

  it("refuses a burn that takes more or less than the burned case, or leaves a set that held it in force", () => {
    const world = worldOf();
    const items = [item("h-a"), item("h-b"), item("h-c")];
    const one = lineOf(world, [], { items });
    const burn = (patch: Record<string, unknown>) =>
      lineOf(world, [one], {
        kind: "burn",
        holdoutReference: ref("2"),
        burnedId: "h-a",
        items: [item("h-b"), item("h-c")],
        retires: [ref("1")],
        owed: 1,
        timestamp: T2,
        ...patch,
      });
    expect(check(world, [one, burn({})]).ok).toBe(true);
    const message = "a burn takes exactly the burned case out of the newest set";
    expect(refuse(world, [one, burn({ items: [item("h-b")] })]).message).toContain(message);
    expect(
      refuse(world, [one, burn({ items: [item("h-b"), item("h-c"), item("h-z")] })]).message,
    ).toContain(message);
    expect(refuse(world, [one, burn({ items: [item("h-a"), item("h-b")] })]).message).toContain(
      message,
    );
    expect(refuse(world, [one, burn({ burnedId: "h-z" })]).message).toContain(message);
    expect(
      refuse(world, [one, burn({ items: [item("h-b"), item("h-y")], burnedId: "h-a" })]).message,
    ).toContain(message);
    expect(refuse(world, [one, burn({ retires: [] })]).message).toBe(
      "[holdout.set-invalid] a burn retires every set that held the burned case and no other",
    );
    // a burn that retires a set that did not hold the case
    const twin = lineOf(world, [one], {
      holdoutReference: ref("3"),
      items: [item("h-x"), item("h-y")],
      timestamp: T2,
    });
    const retiresOther = lineOf(world, [one, twin], {
      kind: "burn",
      holdoutReference: ref("2"),
      burnedId: "h-x",
      items: [item("h-y")],
      retires: [ref("3"), ref("1")],
      owed: 1,
      timestamp: T3,
    });
    expect(refuse(world, [one, twin, retiresOther]).message).toBe(
      "[holdout.set-invalid] a burn retires every set that held the burned case and no other",
    );
    expect(refuse(world, [one, burn({ owed: 0 })]).message).toContain("replacements owed");
  });

  it("refuses to put a burned case back in a set", () => {
    const world = worldOf();
    const one = lineOf(world, [], { items: [item("h-a"), item("h-b")] });
    const burn = lineOf(world, [one], {
      kind: "burn",
      holdoutReference: ref("2"),
      burnedId: "h-a",
      items: [item("h-b")],
      retires: [ref("1")],
      owed: 1,
      timestamp: T2,
    });
    const back = lineOf(world, [one, burn], {
      kind: "rotate",
      holdoutReference: ref("3"),
      items: [item("h-a"), item("h-b")],
      retires: [],
      owed: 0,
      timestamp: T3,
    });
    expect(refuse(world, [one, burn, back]).message).toBe(
      "[holdout.set-invalid] a case that was burned is in the set again",
    );
  });
});

describe("#1468: the queries of a run", () => {
  const query = (world: World, before: readonly string[], patch: Record<string, unknown>) =>
    lineOf(world, before, { timestamp: T2, ...patch }, { by: world.attester, kind: "query" });

  it("refuses a query of a reference that is not in force, or of a suite with no set", () => {
    const world = worldOf();
    const one = lineOf(world, []);
    expect(refuse(world, [one, query(world, [one], { holdoutReference: ref("9") })])).toEqual({
      code: HoldoutCode.Query,
      seq: 1,
      message: "[holdout.query-invalid] a query of a set that is not in force",
    });
    expect(refuse(world, [one, query(world, [one], { suite: "other-eval-suite" })]).code).toBe(
      HoldoutCode.Query,
    );
  });

  it("refuses an open whose month is not the month of its time", () => {
    const world = worldOf();
    const one = lineOf(world, []);
    expect(refuse(world, [one, query(world, [one], { month: "2026-11" })]).message).toBe(
      "[holdout.query-invalid] the month is not the month of the time",
    );
  });

  it("refuses an open twice, a close with no open, a close that changes the run, a close twice", () => {
    const world = worldOf();
    const one = lineOf(world, []);
    const open = query(world, [one], {});
    expect(refuse(world, [one, open, query(world, [one, open], { timestamp: T3 })]).message).toBe(
      "[holdout.query-invalid] the query was opened before",
    );
    const close = (before: readonly string[], patch: Record<string, unknown> = {}) =>
      query(world, before, {
        phase: "close",
        holdoutGap: 0.1,
        verdict: "pass",
        timestamp: T3,
        ...patch,
      });
    expect(refuse(world, [one, close([one])]).message).toBe(
      "[holdout.query-invalid] a close with no matching open",
    );
    expect(refuse(world, [one, open, close([one, open], { queryId: "q2" })]).message).toBe(
      "[holdout.query-invalid] a close with no matching open",
    );
    expect(refuse(world, [one, open, close([one, open], { month: "2026-11" })]).message).toBe(
      "[holdout.query-invalid] a close with no matching open",
    );
    const two = lineOf(world, [one], { holdoutReference: ref("2"), timestamp: T2 });
    const open2 = query(world, [one, two], { timestamp: T3 });
    expect(
      refuse(world, [
        one,
        two,
        open2,
        close([one, two, open2], {
          holdoutReference: ref("2"),
          timestamp: "2026-12-04T00:00:00.000Z",
        }),
      ]).message,
    ).toBe("[holdout.query-invalid] a close with no matching open");
    const closed = close([one, open]);
    expect(check(world, [one, open, closed]).ok).toBe(true);
    expect(
      refuse(world, [
        one,
        open,
        closed,
        close([one, open, closed], { timestamp: "2026-12-04T00:00:00.000Z" }),
      ]).message,
    ).toBe("[holdout.query-invalid] a close with no matching open");
    // an open after the close of the same id is a replay
    expect(
      refuse(world, [
        one,
        open,
        closed,
        query(world, [one, open, closed], { timestamp: "2026-12-04T00:00:00.000Z" }),
      ]).message,
    ).toBe("[holdout.query-invalid] the query was opened before");
  });

  it("lets a close come in the next month: the budget counts the month it was opened in", () => {
    const world = worldOf();
    const one = lineOf(world, [], { timestamp: "2026-11-30T00:00:00.000Z" });
    const open = query(world, [one], { timestamp: "2026-11-30T23:59:59.000Z", month: "2026-11" });
    const close = query(world, [one, open], {
      phase: "close",
      month: "2026-11",
      holdoutGap: 0,
      verdict: "pass",
      timestamp: "2026-12-01T00:00:01.000Z",
    });
    const state = check(world, [one, open, close]);
    expect(state.ok).toBe(true);
    const suite = must(state.suites.get("desk-eval-suite"));
    expect(queriesUsedOf(suite, "2026-11")).toBe(1);
    expect(queriesUsedOf(suite, "2026-12")).toBe(0);
  });

  it("counts an open that was never closed, and every suite apart", () => {
    const world = worldOf();
    const one = lineOf(world, []);
    const two = lineOf(world, [one], { suite: "b-eval-suite", timestamp: T2 });
    const open = query(world, [one, two], { timestamp: T3, queryId: "q9" });
    const state = check(world, [one, two, open]);
    expect(queriesUsedOf(state.suites.get("desk-eval-suite"), "2026-12")).toBe(1);
    expect(queriesUsedOf(state.suites.get("b-eval-suite"), "2026-12")).toBe(0);
  });
});
