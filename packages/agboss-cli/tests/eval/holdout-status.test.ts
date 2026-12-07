/**
 * #1468 — what `agboss holdout status` and `verify` say of the signed state and the pins: figures only, a pin that names no set
 * in force, a stored set that is not the one the custodian signed or cannot be read.
 */
import {
  appendHoldoutRecord,
  bundleOfRecords,
  custodianPayloadOf,
  holdoutReferenceOf,
  type HoldoutBundle,
  type HoldoutState,
} from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { worldOf } from "../../../agboss/tests/eval/holdout/support.js";
import { pinnedOf, type SuitePin } from "../../src/eval/holdout-pins.js";
import {
  pinProblemsOf,
  statusLinesOf,
  statusOf,
  storedProblemsOf,
  unverifiedSetsMessage,
  unverifiedStateMessage,
} from "../../src/eval/holdout-status.js";

const pin = (name: string, holdoutReference?: string, holdoutBudget?: number): SuitePin => ({
  name,
  holdoutReference,
  holdoutBudget,
  holdoutMaxGap: undefined,
});

const bundleOf = (...names: string[]): HoldoutBundle => {
  const made = bundleOfRecords(names.map((name) => ({ name, input: `secret of ${name}` })));
  if (!("bundle" in made)) throw new Error("a bundle");
  return made.bundle;
};

/** A state built from a custodian's publication through the real chain code. */
async function stateWith(): Promise<{
  readonly state: HoldoutState;
  readonly bundle: HoldoutBundle;
  readonly reference: string;
}> {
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

const NOW = new Date("2026-12-10T10:00:00.000Z");

describe("#1468: holdout status", () => {
  it("is figures per suite: the pin and whether it is in force, the age of the set, burns, replacements, queries left", async () => {
    const { state, reference } = await stateWith();
    const changed = state.suites.get("desk-eval-suite")?.changedAt ?? "";
    const ageDays = Math.floor((NOW.getTime() - Date.parse(changed)) / 86_400_000);
    expect(statusOf(state, [pin("desk-eval-suite", reference, 4)], 7, NOW)).toEqual([
      {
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
      },
    ]);
  });

  it("counts the days between the signing and now, a day being 24 hours", async () => {
    const { state } = await stateWith();
    const changed = Date.parse(state.suites.get("desk-eval-suite")?.changedAt ?? "");
    for (const days of [0, 1, 40]) {
      const at = new Date(changed + days * 86_400_000 + 3_600_000);
      expect(statusOf(state, [], undefined, at)[0]?.setAgeDays).toBe(days);
    }
    expect(statusOf(state, [], undefined, new Date(changed + 86_399_999))[0]?.setAgeDays).toBe(0);
    // a set signed in the future is no age below zero
    expect(statusOf(state, [], undefined, new Date(changed - 5 * 86_400_000))[0]?.setAgeDays).toBe(
      0,
    );
  });

  it("takes the suite's own budget, then the project's, then ten", async () => {
    const { state } = await stateWith();
    expect(statusOf(state, [pin("desk-eval-suite", undefined, 2)], 7, NOW)[0]?.budget).toBe(2);
    expect(statusOf(state, [pin("desk-eval-suite")], 7, NOW)[0]?.budget).toBe(7);
    expect(statusOf(state, [pin("desk-eval-suite")], undefined, NOW)[0]?.budget).toBe(10);
  });

  it("lists a suite that pins a holdout and has no records, and a suite the chain has that pins none, by name", async () => {
    const { state } = await stateWith();
    const ref = holdoutReferenceOf("e".repeat(64));
    const all = statusOf(
      state,
      [pin("zed-eval-suite", ref), pin("plain-eval-suite")],
      undefined,
      NOW,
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

  it("prints no case name or content, and says it in words", async () => {
    const { state, reference } = await stateWith();
    const lines = statusOf(state, [pin("desk-eval-suite", reference)], undefined, NOW).flatMap(
      (one) => statusLinesOf(one),
    );
    expect(lines.join("\n")).not.toMatch(/secret|"a"|name/u);
    expect(lines[0]).toBe(`desk-eval-suite: ${reference} (in force)`);
    expect(lines[1]).toMatch(
      /^ {2}newest set: holdout:sha256:[0-9a-f]{64}, 3 cases, signed \d+ days ago$/u,
    );
    expect(lines[2]).toBe("  burned: 0, replacements owed: 0");
    expect(lines[3]).toBe("  queries in 2026-12: 0 of 10 used, 10 left");
  });

  it("says when nothing is pinned, in force or signed", () => {
    const empty = { ok: true, findings: [], records: [], suites: new Map() };
    const ref = holdoutReferenceOf("f".repeat(64));
    const [one] = statusOf(empty, [pin("a-eval-suite", ref)], undefined, NOW);
    expect(one && statusLinesOf(one)).toEqual([
      `a-eval-suite: ${ref} (NOT in force)`,
      "  newest set: none",
      "  burned: 0, replacements owed: 0",
      "  queries in 2026-12: 0 of 10 used, 10 left",
    ]);
    const [bare] = statusOf(empty, [pin("a-eval-suite", ref)], undefined, NOW);
    expect(bare && statusLinesOf({ ...bare, holdoutReference: null, pinnedInForce: null })[0]).toBe(
      "a-eval-suite: no holdoutReference pinned",
    );
  });
});

describe("#1468: holdout verify of the pins and the stored sets", () => {
  it("accepts a pin that is a set in force and a store that holds exactly it", async () => {
    const { state, bundle, reference } = await stateWith();
    const pins = pinnedOf([pin("desk-eval-suite", reference), pin("plain-eval-suite")]);
    expect(pins.map((one) => one.name)).toEqual(["desk-eval-suite"]);
    expect(pinProblemsOf(state, pins)).toEqual([]);
    expect(await storedProblemsOf(state, pins, async () => bundle.text)).toEqual([]);
  });

  it("names a pin that is no set in force, never the value", async () => {
    const { state } = await stateWith();
    expect(
      pinProblemsOf(
        state,
        pinnedOf([
          pin("b-eval-suite", holdoutReferenceOf("9".repeat(64))),
          pin("desk-eval-suite", holdoutReferenceOf("8".repeat(64))),
        ]),
      ),
    ).toEqual([
      "b-eval-suite: the pinned holdoutReference is not a set the custodian signed and left in force",
      "desk-eval-suite: the pinned holdoutReference is not a set the custodian signed and left in force",
    ]);
  });

  it("names a stored set that is swapped, missing or unreadable; a pin that is no set in force is the pins' problem", async () => {
    const { state, bundle, reference } = await stateWith();
    const pins = pinnedOf([pin("desk-eval-suite", reference)]);
    const swapped = ["desk-eval-suite: the stored set is not the one the custodian signed"];
    expect(await storedProblemsOf(state, pins, async () => undefined)).toEqual(swapped);
    expect(
      await storedProblemsOf(state, pins, async () => bundle.text.replace("secret of a", "other")),
    ).toEqual(swapped);
    expect(
      await storedProblemsOf(state, pins, async () => {
        throw new Error("denied");
      }),
    ).toEqual(["desk-eval-suite: the stored set cannot be read"]);
    expect(
      await storedProblemsOf(
        state,
        pinnedOf([
          pin("desk-eval-suite", holdoutReferenceOf("1".repeat(64))),
          pin("q-eval-suite", reference),
        ]),
        async () => undefined,
      ),
    ).toEqual([]);
  });

  it("reads the set by the digest at the end of the reference, whichever form it is in", async () => {
    const { state, bundle } = await stateWith();
    const seen: string[] = [];
    const adapter = `s3://bucket/key@sha256:${bundle.digest}`;
    expect(pinProblemsOf(state, pinnedOf([pin("desk-eval-suite", adapter)]))).toHaveLength(1);
    await storedProblemsOf(
      state,
      pinnedOf([pin("desk-eval-suite", holdoutReferenceOf(bundle.digest))]),
      async (digest) => {
        seen.push(digest);
        return bundle.text;
      },
    );
    expect(seen).toEqual([bundle.digest]);
  });
});

describe("what verify says when it refuses", () => {
  it("joins what did not verify, in the order found", () => {
    expect(unverifiedStateMessage([{ message: "[a] one" }, { message: "[b] two" }])).toBe(
      "the holdout's signed state does not verify: [a] one; [b] two",
    );
    expect(unverifiedSetsMessage(["x: first", "y: second"])).toBe(
      "the holdout does not verify: x: first; y: second",
    );
  });
});
