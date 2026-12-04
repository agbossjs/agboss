/**
 * #1468 — what `agboss holdout status` and `verify` say of the signed state and the pins: figures only, a pin that names no set
 * in force, a stored set that is not the one the custodian signed.
 */
import { describe, expect, it } from "vitest";
import {
  appendHoldoutRecord,
  bundleOfRecords,
  custodianPayloadOf,
  holdoutReferenceOf,
  type HoldoutBundle,
  type HoldoutState,
} from "@agboss/core/internal";
import {
  pinProblemsOf,
  statusLinesOf,
  statusOf,
  storedProblemsOf,
} from "../../src/eval/holdout-status.js";

const bundleOf = (...names: string[]): HoldoutBundle => {
  const made = bundleOfRecords(names.map((name) => ({ name, input: `secret of ${name}` })));
  if (!("bundle" in made)) throw new Error("a bundle");
  return made.bundle;
};

/** A state built from the records of the custodian through the real chain code. */
async function stateWith(): Promise<{
  readonly state: HoldoutState;
  readonly bundle: HoldoutBundle;
  readonly reference: string;
}> {
  // the signers and the chain are the core's own tests' business: here a registry-free state is read through the verifier
  const { worldOf } = await import("../../../agboss/tests/eval/holdout/support.js");
  const world = worldOf();
  const bundle = bundleOf("a", "b", "c");
  await world.store.writeBundle(bundle.digest, bundle.text);
  const reference = holdoutReferenceOf(bundle.digest);
  const first = await appendHoldoutRecord(
    world.access,
    world.signerOf(world.custodian),
    (state, place) =>
      custodianPayloadOf(
        state,
        { kind: "publish", suite: "desk-eval-suite", reference, bundle },
        place,
      ),
  );
  return { state: first.state, bundle, reference };
}

describe("#1468: holdout status", () => {
  it("is figures per suite: the pin and whether it is in force, the age of the set, burns, replacements, queries left", async () => {
    const { state, reference } = await stateWith();
    const now = new Date("2026-12-10T10:00:00.000Z");
    const changed = state.suites.get("desk-eval-suite")?.changedAt ?? "";
    const ageDays = Math.floor((now.getTime() - Date.parse(changed)) / 86_400_000);
    const [one] = statusOf(
      state,
      [{ name: "desk-eval-suite", holdoutReference: reference, holdoutBudget: 4 }],
      7,
      now,
    );
    expect(one).toEqual({
      suite: "desk-eval-suite",
      holdoutReference: reference,
      pinnedInForce: true,
      latestReference: reference,
      cases: 3,
      setAgeDays: ageDays,
      burned: 0,
      owed: 0,
      month: "2026-12",
      budget: 4,
      used: 0,
      left: 4,
    });
  });

  it("takes the project's budget when the suite has none, and the default when neither", async () => {
    const { state } = await stateWith();
    const now = new Date("2026-12-10T10:00:00.000Z");
    const pins = [{ name: "desk-eval-suite" }];
    expect(statusOf(state, pins, 7, now)[0]?.budget).toBe(7);
    expect(statusOf(state, pins, undefined, now)[0]?.budget).toBe(10);
  });

  it("lists a suite that pins a holdout and has no records, and a suite the chain has that pins none, by name", async () => {
    const { state } = await stateWith();
    const now = new Date("2026-12-10T10:00:00.000Z");
    const ref = holdoutReferenceOf("e".repeat(64));
    const all = statusOf(
      state,
      [{ name: "zed-eval-suite", holdoutReference: ref }, { name: "plain-eval-suite" }],
      undefined,
      now,
    );
    expect(all.map((one) => one.suite)).toEqual(["desk-eval-suite", "zed-eval-suite"]);
    expect(all[1]).toMatchObject({
      holdoutReference: ref,
      pinnedInForce: false,
      latestReference: null,
      cases: null,
      setAgeDays: null,
      burned: 0,
      owed: 0,
    });
    expect(all[0]).toMatchObject({ holdoutReference: null, pinnedInForce: null });
  });

  it("is never negative: a set signed in the future is no age below zero", async () => {
    const { state } = await stateWith();
    expect(
      statusOf(state, [], undefined, new Date("2000-01-01T00:00:00.000Z"))[0]?.setAgeDays,
    ).toBe(0);
  });

  it("prints no case name or content", async () => {
    const { state, reference } = await stateWith();
    const lines = statusOf(
      state,
      [{ name: "desk-eval-suite", holdoutReference: reference }],
      undefined,
      new Date("2026-12-10T10:00:00.000Z"),
    ).flatMap((one) => statusLinesOf(one));
    expect(lines.join("\n")).not.toMatch(/secret|"a"|name/u);
    expect(lines[0]).toBe(`desk-eval-suite: ${reference} (in force)`);
    expect(lines[1]).toMatch(
      /^ {2}newest set: holdout:sha256:[0-9a-f]{64}, 3 cases, signed \d+ days ago$/u,
    );
    expect(lines[2]).toBe("  burned: 0, replacements owed: 0");
    expect(lines[3]).toBe("  queries in 2026-12: 0 of 10 used, 10 left");
  });

  it("says when nothing is pinned, in force or signed", () => {
    const one = statusOf(
      { ok: true, findings: [], records: [], suites: new Map() },
      [{ name: "a-eval-suite", holdoutReference: holdoutReferenceOf("f".repeat(64)) }],
      undefined,
      new Date("2026-12-10T00:00:00.000Z"),
    )[0];
    expect(statusLinesOf(one ?? ({} as never))).toEqual([
      `a-eval-suite: ${holdoutReferenceOf("f".repeat(64))} (NOT in force)`,
      "  newest set: none",
      "  burned: 0, replacements owed: 0",
      "  queries in 2026-12: 0 of 10 used, 10 left",
    ]);
    const bare = statusLinesOf({
      ...(one as object),
      holdoutReference: null,
      pinnedInForce: null,
    } as never);
    expect(bare[0]).toBe("a-eval-suite: no holdoutReference pinned");
  });
});

describe("#1468: holdout verify of the pins and the stored sets", () => {
  it("accepts a pin that is a set in force and a store that holds exactly it", async () => {
    const { state, bundle, reference } = await stateWith();
    const pins = [
      { name: "desk-eval-suite", holdoutReference: reference },
      { name: "plain-eval-suite" },
    ];
    expect(pinProblemsOf(state, pins)).toEqual([]);
    expect(await storedProblemsOf(state, pins, async () => bundle.text)).toEqual([]);
  });

  it("names a pin that is no reference and a pin that is no set in force, never the value", async () => {
    const { state } = await stateWith();
    expect(
      pinProblemsOf(state, [
        { name: "a-eval-suite", holdoutReference: "holdout:latest" },
        { name: "b-eval-suite", holdoutReference: holdoutReferenceOf("9".repeat(64)) },
        { name: "desk-eval-suite", holdoutReference: holdoutReferenceOf("8".repeat(64)) },
      ]),
    ).toEqual([
      "a-eval-suite: holdoutReference is not a digest-pinned reference",
      "b-eval-suite: the pinned holdoutReference is not a set the custodian signed and left in force",
      "desk-eval-suite: the pinned holdoutReference is not a set the custodian signed and left in force",
    ]);
  });

  it("names a stored set that is swapped, missing or unreadable", async () => {
    const { state, bundle, reference } = await stateWith();
    const pins = [{ name: "desk-eval-suite", holdoutReference: reference }];
    const problem = ["desk-eval-suite: the stored set is not the one the custodian signed"];
    expect(await storedProblemsOf(state, pins, async () => undefined)).toEqual(problem);
    expect(
      await storedProblemsOf(state, pins, async () => bundle.text.replace("secret of a", "other")),
    ).toEqual(problem);
    expect(
      await storedProblemsOf(state, pins, async () => {
        throw new Error("denied");
      }),
    ).toEqual(problem);
    // a pin that names nothing in force is the pins' problem, not the store's
    expect(
      await storedProblemsOf(
        state,
        [{ name: "desk-eval-suite", holdoutReference: "x" }, { name: "q" }],
        async () => undefined,
      ),
    ).toEqual([]);
  });
});
