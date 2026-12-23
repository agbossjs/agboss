/**
 * #1589 AC5: what a person reads before the key is touched for an intent change, or for signatures under one: the nodes, the
 * cohorts, the cases it covers and the cases of the project that is now; the same, whole, as data.
 */
import { describe, expect, it } from "vitest";
import type { IntentChange, ItemStatus } from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { Analysis } from "../../src/eval/approve-analysis.js";
import {
  blastRadiusLines,
  blastRadiusOf,
  intentsOfSigning,
} from "../../src/eval/approve-blast-radius.js";

const intentOf = (scope: Partial<IntentChange["scope"]> = {}): IntentChange => ({
  id: "refund-30d",
  workflow: "desk",
  statement: "refunds in 30 days",
  scope: { cohorts: ["region:eu"], ...scope },
});
const ITEM = "intent-change:desk/refund-30d";

/** A project with these cases: name → [cohorts, nodes]. */
const projectOf = (
  cases: Record<string, readonly [string[], string[] | undefined]>,
  intent: IntentChange = intentOf(),
): Analysis =>
  asFixture<Analysis>({
    surfaces: new Map([
      ...Object.keys(cases).map((id) => [id, {}] as const),
      ["judge:j", {}],
      [ITEM, {}],
    ]),
    cohorts: new Map(Object.entries(cases).map(([id, [cohorts]]) => [id, cohorts])),
    nodes: new Map(
      Object.entries(cases).flatMap(([id, [, nodes]]) =>
        nodes === undefined ? [] : [[id, nodes]],
      ),
    ),
    intentFiles: { intents: new Map([[ITEM, { intent, hash: "h" }]]) },
  });

const EU = ["*", "region:eu"];

describe("the blast radius of an intent change", () => {
  it("AC5: prints and returns blast radius before signing: every node, every case matching, and the cases of the project it covers", () => {
    const found = projectOf({
      "case:s/b": [EU, ["refund-agent"]],
      "case:s/a": [EU, ["shipping-agent"]],
      "case:s/c": [["*", "region:us"], ["refund-agent"]],
    });
    const radius = blastRadiusOf(intentOf(), ITEM, found);
    expect(radius).toEqual({
      itemId: ITEM,
      workflow: "desk",
      cohorts: ["region:eu"],
      nodes: "all",
      cases: "all-matching",
      matchedCaseIds: ["case:s/a", "case:s/b"],
    });
    expect(blastRadiusLines(radius)).toEqual([
      `blast radius of ${ITEM}:`,
      "  cohorts: region:eu · nodes: every node of the workflow · cases: every case matching the cohorts and nodes",
      "  covers 2 case(s) in this project: case:s/a, case:s/b",
    ]);
  });

  it("AC5: names the nodes and the cases the scope restricts to, and counts only what they cover", () => {
    const intent = intentOf({ nodes: ["refund-agent"], cases: ["s/a", "case:s/c"] });
    const found = projectOf(
      {
        "case:s/a": [EU, ["refund-agent"]],
        "case:s/b": [EU, ["refund-agent"]],
        "case:s/c": [EU, ["shipping-agent"]],
        "case:s/d": [EU, undefined],
      },
      intent,
    );
    const radius = blastRadiusOf(intent, ITEM, found);
    expect(radius.nodes).toEqual(["refund-agent"]);
    expect(radius.cases).toEqual(["case:s/a", "case:s/c"]);
    // s/c is named but runs another node, s/b runs the node but is not named: only s/a is covered
    expect(radius.matchedCaseIds).toEqual(["case:s/a"]);
    expect(blastRadiusLines(radius)[1]).toBe(
      "  cohorts: region:eu · nodes: refund-agent · cases: case:s/a, case:s/c",
    );
  });

  it("covers no case: says so; many cases: prints ten and counts the rest, the data keeps all", () => {
    const none = blastRadiusOf(intentOf(), ITEM, projectOf({}));
    expect(blastRadiusLines(none)[2]).toBe("  covers 0 case(s) in this project");
    const many = Object.fromEntries(
      Array.from({ length: 13 }, (_, n) => [`case:s/c${String(n).padStart(2, "0")}`, [EU, ["n"]]]),
    ) as Record<string, readonly [string[], string[]]>;
    const radius = blastRadiusOf(intentOf(), ITEM, projectOf(many));
    expect(radius.matchedCaseIds).toHaveLength(13);
    const line = blastRadiusLines(radius)[2] ?? "";
    expect(line).toContain("covers 13 case(s) in this project: case:s/c00, case:s/c01");
    expect(line).toContain("case:s/c09 … 3 more");
    expect(line).not.toContain("case:s/c10");
  });

  it("names several cohorts and nodes with a comma and a space; ten ids print whole, an eleventh is counted", () => {
    const intent = intentOf({
      cohorts: ["region:eu", "plan:pro"],
      nodes: ["a", "b"],
      cases: ["s/x", "s/y"],
    });
    const radius = blastRadiusOf(intent, ITEM, projectOf({}, intent));
    expect(blastRadiusLines(radius)[1]).toBe(
      "  cohorts: region:eu, plan:pro · nodes: a, b · cases: case:s/x, case:s/y",
    );
    const ten = Array.from({ length: 10 }, (_, n) => `case:s/c${String(n)}`);
    const exact = blastRadiusLines({ ...radius, matchedCaseIds: ten })[2];
    expect(exact).toBe(`  covers 10 case(s) in this project: ${ten.join(", ")}`);
    const eleven = blastRadiusLines({ ...radius, matchedCaseIds: [...ten, "case:s/c10"] })[2];
    expect(eleven).toBe(`  covers 11 case(s) in this project: ${ten.join(", ")} … 1 more`);
  });

  it("is told for the intent change being signed, and for the one the chosen items are signed under, once each", () => {
    const found = projectOf({ "case:s/a": [EU, ["n"]] });
    // files that are no intent change of the chosen ones are not asked for: a case id, or an id nobody chose
    for (const trap of ["case:s/a", "Stryker was here"])
      (found.intentFiles.intents as Map<string, unknown>).set(trap, {
        intent: intentOf(),
        hash: "h",
      });
    const chosen = [
      asFixture<ItemStatus>({ itemId: ITEM }),
      asFixture<ItemStatus>({ itemId: "case:s/a" }),
    ];
    expect(intentsOfSigning(found, chosen, undefined).map((one) => one.itemId)).toEqual([ITEM]);
    expect(
      intentsOfSigning(found, [asFixture<ItemStatus>({ itemId: "case:s/a" })], undefined),
    ).toEqual([]);
    const under = { itemId: ITEM, current: { intent: intentOf() } };
    expect(
      intentsOfSigning(found, [asFixture<ItemStatus>({ itemId: "case:s/a" })], under).map(
        (one) => one.itemId,
      ),
    ).toEqual([ITEM]);
    expect(intentsOfSigning(found, chosen, under)).toHaveLength(1);
    // an intent change whose file did not read has none to show
    expect(
      intentsOfSigning(
        found,
        [asFixture<ItemStatus>({ itemId: "intent-change:desk/x" })],
        undefined,
      ),
    ).toEqual([]);
  });
});
