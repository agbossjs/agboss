/**
 * #1615 AC2: an enqueue that stalled is refused once its claim is over, and until then the root queue remembers the run it would
 * repeat: no retention, however short, takes the row of an ended root sooner than a claim holds.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { retentionSourcesOf } from "../../src/application/retention-sources.js";
import { hours, minutes, ms, seconds, type Milliseconds } from "../../src/units/index.js";
import { scheduledApplication, scheduleWith } from "./fixtures/firing.application.js";

async function retentionOfRoots(
  pauseRecordRetention: Milliseconds,
  timeouts: readonly Milliseconds[],
): Promise<Milliseconds | undefined> {
  const schedules = timeouts.map((timeout, index) =>
    scheduleWith({ name: `n${String(index)}-schedule`, timeout }),
  );
  const assembled = await applicationOf(scheduledApplication("memory", schedules, []));
  const sources = retentionSourcesOf({ records: {}, clock: {} } as never, {
    ...assembled,
    pauseRecordRetention,
  });
  return sources.expiries?.find(({ what }) => what === "the ended roots of the root queue")
    ?.retention;
}

describe("#1615: the retention of the ended roots", () => {
  it("is never shorter than the longest claim of a schedule: its timeout and the store's 15 s", async () => {
    expect(await retentionOfRoots(seconds(1), [seconds(20), minutes(2), seconds(30)])).toBe(
      ms(minutes(2) + seconds(15)),
    );
  });

  it("stays as it was set when it is longer", async () => {
    expect(await retentionOfRoots(hours(1), [seconds(20)])).toBe(hours(1));
  });

  it("without a schedule: as long as the claim that settles what an earlier build left", async () => {
    expect(await retentionOfRoots(seconds(1), [])).toBe(seconds(15));
  });
});
