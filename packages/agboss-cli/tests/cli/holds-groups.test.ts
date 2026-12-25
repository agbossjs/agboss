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
