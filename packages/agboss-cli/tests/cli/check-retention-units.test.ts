/**
 * #865 AC1, decisions 35, 114, 147: Layer-3 warning `[retention.compaction-shorter-than-schedule]`
 * when `retention.fullPayloadGraceWindow` is shorter than `gates.schedule.eval.every`.
 */
import { hours, minutes, seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { compactionScheduleWarningOf } from "../../src/cli/check-retention.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";

const policyOf = (parts: Record<string, unknown>): GatesPolicy => asFixture<GatesPolicy>(parts);

describe("#865 AC1: compactionScheduleWarningOf", () => {
  it("stays silent when fullPayloadGraceWindow is unset (Ttl.Forever / disabled) or when no schedule cadence is configured", () => {
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: undefined },
        policyOf({ gates: { schedule: { eval: { every: "24h" } } } }),
      ),
    ).toBeUndefined();
    expect(
      compactionScheduleWarningOf({ fullPayloadGraceWindow: hours(1) }, undefined),
    ).toBeUndefined();
    expect(
      compactionScheduleWarningOf({ fullPayloadGraceWindow: hours(1) }, policyOf({})),
    ).toBeUndefined();
    expect(
      compactionScheduleWarningOf({ fullPayloadGraceWindow: hours(1) }, policyOf({ gates: {} })),
    ).toBeUndefined();
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: hours(1) },
        policyOf({ gates: { schedule: {} } }),
      ),
    ).toBeUndefined();
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: hours(1) },
        policyOf({ gates: { schedule: { eval: {} } } }),
      ),
    ).toBeUndefined();
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: hours(1) },
        policyOf({ gates: { schedule: { eval: { every: "not-a-duration" } } } }),
      ),
    ).toBeUndefined();
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: seconds(1) },
        policyOf({ gates: { schedule: { eval: { every: "foo5000ms" } } } }),
      ),
    ).toBeUndefined();
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: seconds(1) },
        policyOf({ gates: { schedule: { eval: { every: "5000msx" } } } }),
      ),
    ).toBeUndefined();
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: minutes(1) },
        policyOf({ gates: { schedule: { eval: { every: 0 } } } }),
      ),
    ).toBeUndefined();
  });

  it("stays silent when fullPayloadGraceWindow is equal to or longer than gates.schedule.eval.every", () => {
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: hours(24) },
        policyOf({ gates: { schedule: { eval: { every: "24h" } } } }),
      ),
    ).toBeUndefined();
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: hours(72) },
        policyOf({ gates: { schedule: { eval: { every: "24h" } } } }),
      ),
    ).toBeUndefined();
  });

  it("emits [retention.compaction-shorter-than-schedule] when fullPayloadGraceWindow is shorter than gates.schedule.eval.every", () => {
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: hours(24) },
        policyOf({ gates: { schedule: { eval: { every: "7d" } } } }),
      ),
    ).toBe(
      "[retention.compaction-shorter-than-schedule] retention.fullPayloadGraceWindow (86400000 ms) is shorter than gates.schedule.eval.every (7d): unflagged execution payloads will be compacted before the scheduled eval can score or mine them",
    );
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: seconds(86_399) },
        policyOf({ gates: { schedule: { eval: { every: "24h" } } } }),
      ),
    ).toBe(
      "[retention.compaction-shorter-than-schedule] retention.fullPayloadGraceWindow (86399000 ms) is shorter than gates.schedule.eval.every (24h): unflagged execution payloads will be compacted before the scheduled eval can score or mine them",
    );
    expect(
      compactionScheduleWarningOf(
        { fullPayloadGraceWindow: seconds(1) },
        policyOf({ gates: { schedule: { eval: { every: "5000ms" } } } }),
      ),
    ).toBe(
      "[retention.compaction-shorter-than-schedule] retention.fullPayloadGraceWindow (1000 ms) is shorter than gates.schedule.eval.every (5000ms): unflagged execution payloads will be compacted before the scheduled eval can score or mine them",
    );
  });
});
