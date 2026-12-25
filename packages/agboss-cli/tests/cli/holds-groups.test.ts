/** #1552 AC3: the grouping of `agboss holds list`, on a fixed clock. */
import { describe, expect, it } from "vitest";
import { HoldReason, type HeldExecution } from "@agboss/core";
import { ageText, groupHeld, heldLine } from "../../src/holds-groups.js";

const held = (
  id: string,
  reason: HoldReason,
  build: string | undefined,
  at: string,
): HeldExecution => ({
  executionId: id,
  tenantId: "default",
  reason,
  heldByBuildId: build,
  heldAt: new Date(at),
  holdEpoch: 1,
});

describe("#1552 groupHeld", () => {
  const now = new Date("2026-12-13T12:00:00.000Z");

  it("one group per (reason, build) with the count and the oldest, ordered by reason then build, no build last", () => {
    const groups = groupHeld(
      [
        held("a", HoldReason.NoCompatibleBuild, "b2", "2026-12-13T10:00:00.000Z"),
        held("b", HoldReason.NoCompatibleBuild, "b2", "2026-12-13T09:00:00.000Z"),
        held("c", HoldReason.NoCompatibleBuild, undefined, "2026-12-13T11:00:00.000Z"),
        held("d", HoldReason.NoCompatibleBuild, "b1", "2026-12-12T12:00:00.000Z"),
      ],
      now,
    );

    expect(
      groups.map((one) => [one.heldByBuildId, one.count, one.oldestHeldAt, one.oldestAgeMs]),
    ).toEqual([
      ["b1", 1, "2026-12-12T12:00:00.000Z", 86_400_000],
      ["b2", 2, "2026-12-13T09:00:00.000Z", 10_800_000],
      [undefined, 1, "2026-12-13T11:00:00.000Z", 3_600_000],
    ]);
  });

  it("every reason has a recommendation naming its own lift dry run; a future-dated hold has age 0", () => {
    const groups = groupHeld(
      Object.values(HoldReason).map((reason) =>
        held(reason, reason, "b", "2026-12-13T13:00:00.000Z"),
      ),
      now,
      [["tenant", "t"]],
    );

    expect(groups).toHaveLength(Object.values(HoldReason).length);
    for (const group of groups) {
      expect(group.recommendedCommand).toBe(
        `agboss holds lift --reason ${group.reason} --build b --tenant t --dry-run`,
      );
      expect(group.recommendedAction.length).toBeGreaterThan(0);
      expect(group.oldestAgeMs).toBe(0);
    }
  });

  it("#1851: the line of a hold this build does not know the reason of shows the recorded word", () => {
    const one = held("a", HoldReason.Unrecognised, "b", "2026-12-13T10:00:00.000Z");

    expect(heldLine({ ...one, recordedReason: "reason-of-a-later-build" })).toContain(
      "  unrecognised (reason-of-a-later-build)  build b  ",
    );
    expect(
      heldLine(held("a", HoldReason.AnswerNotTaken, "b", "2026-12-13T10:00:00.000Z")),
    ).toContain("  answer-not-taken  build b  ");
  });

  it("#1878: the line of an execution taken over too often says where and how often its process died", () => {
    const one = held("a", HoldReason.TakeoverLimit, "b", "2026-12-13T10:00:00.000Z");

    expect(
      heldLine({ ...one, detail: "execution a lost its process 3 times in pay-action" }),
    ).toContain("  takeover-limit: execution a lost its process 3 times in pay-action  build b  ");
  });

  it("#1843: the line of an effect asked again shows the count and omits it otherwise", () => {
    const one = held("a", HoldReason.EffectOutcomeUnknown, "b", "2026-12-13T10:00:00.000Z");

    expect(
      heldLine({
        ...one,
        unknownEffects: [{ name: "charge", callId: "call-1", executionId: "a", timesAsked: 2 }],
      }),
    ).toContain("charge (call call-1) of a (asked again: 2)");
    expect(
      heldLine({
        ...one,
        unknownEffects: [{ name: "charge", callId: "call-1", executionId: "a" }],
      }),
    ).not.toContain("asked again");
  });

  it("ageText names the largest whole unit", () => {
    expect([0, 59_000, 60_000, 3_600_000, 90_000_000].map(ageText)).toEqual([
      "0s",
      "59s",
      "1m",
      "1h",
      "1d",
    ]);
  });
});

describe("#1621 heldLine: a step that was not undone", () => {
  const line = (mixed: object): string =>
    heldLine({
      ...held("a", HoldReason.EffectOutcomeUnknown, "b1", "2026-12-13T10:00:00.000Z"),
      unknownEffects: [{ name: "pay-action", mixed: { own: ["charge"], others: [], ...mixed } }],
    }).split("  not undone: ")[1] ?? "";

  it("who relies on its payment is named, and how many more there may be", () => {
    expect(line({ reliedOn: [{ name: "charge", executionIds: ["e-2", "e-3"] }] })).toBe(
      "pay-action (own: charge; charge relied on by e-2, e-3)",
    );
    expect(line({ reliedOn: [{ name: "charge", executionIds: ["e-2"], unlisted: 4 }] })).toBe(
      "pay-action (own: charge; charge relied on by e-2, up to 4 more executions)",
    );
  });

  it("a later step of its own execution that has the payment is named with its visit", () => {
    const visits = [{ nodeId: "ship-action", visitNumber: 2 }];
    const reliedOn = [{ name: "charge", executionIds: [], visits, unlistedVisits: 3 }];
    expect(line({ reliedOn })).toBe(
      "pay-action (own: charge; charge relied on by ship-action (visit 2), up to 3 more visits)",
    );
  });

  it("an effect another step's undo has taken is named with both; without a name it says so", () => {
    const step = { undo: "refund-action", step: "charge-action", visitNumber: 1 };
    expect(line({ otherSteps: [{ name: "charge", ...step }] })).toBe(
      "pay-action (own: charge; not its own: charge of charge-action, undone by its refund-action)",
    );
    expect(line({ otherSteps: [{ name: "charge", step: "charge-action" }] })).toBe(
      "pay-action (own: charge; not its own: charge of charge-action)",
    );
    expect(line({ otherSteps: [{ name: "charge" }] })).toBe(
      "pay-action (own: charge; not its own: charge, undone for another step)",
    );
  });

  it("an effect whose record expired, and one that is still pending, say so", () => {
    expect(line({ expired: ["charge"], pending: ["ship"] })).toBe(
      "pay-action (own: charge; record expired: charge; still pending: ship)",
    );
  });

  it("another execution's effect, and one nobody knows the maker of", () => {
    const others = [{ name: "fee", executionId: "e-9" }, { name: "tax" }];
    expect(line({ own: [], others })).toBe(
      "pay-action (own: none known; not its own: fee by e-9, tax by an execution not known)",
    );
  });
});
