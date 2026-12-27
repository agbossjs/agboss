/**
 * #1307, #1492: the pause's channel was asked and the step's own write lost — `markAsked` marks it sent, writing its
 * `opened`; for a channel that polls it also schedules the first poll (the interval after now), as the step's own
 * `markSent` does, and for one that does not it schedules none.
 */
import { describe, expect, it, vi } from "vitest";
import { markAsked } from "../../src/flow/runtime/pause-asked.js";
import type { PauseChannel } from "../../src/flow/runtime/pause-channel.js";
import type { PauseStepSite } from "../../src/flow/runtime/pause-open.js";
import { minutes } from "../../src/units/index.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { asFixture } from "../helpers/as-fixture.js";

const NOW = new Date("2026-01-05T11:00:00.000Z");

function site() {
  const mark = vi.fn(() => Promise.resolve(true));
  const delivered = vi.fn();
  const opened = vi.fn();
  const recipients = { channel: "c", listeners: ["l"] };
  const fixture = asFixture<PauseStepSite>({
    pauses: { markSentByTenantIdAndPauseId: mark },
    clock: { now: () => NOW },
    notices: { recipientsOf: () => recipients, delivered, tally: { opened } },
  });
  return { fixture, mark, delivered, opened, recipients };
}

const channel = (polls: boolean): PauseChannel =>
  asFixture<PauseChannel>({
    name: "c",
    sender: polls ? { send: vi.fn(), poll: vi.fn() } : { send: vi.fn() },
    pollInterval: minutes(2),
  });

describe("#1492 markAsked", () => {
  it("marks the pause sent with its recipients and no reference, tells the notices were written and the pause opened", async () => {
    const at = site();

    await markAsked(at.fixture, pauseOf("p1"), undefined);

    expect(at.mark).toHaveBeenCalledWith("default", "p1", at.recipients, undefined, undefined);
    expect(at.delivered).toHaveBeenCalledTimes(1);
    expect(at.opened).toHaveBeenCalledWith(pauseOf("p1"));
  });

  it("a channel that polls has its first poll scheduled the interval after now; one that does not has none", async () => {
    const polling = site();
    const silent = site();

    await markAsked(polling.fixture, pauseOf("p1"), channel(true));
    await markAsked(silent.fixture, pauseOf("p1"), channel(false));

    expect(polling.mark).toHaveBeenCalledWith(
      "default",
      "p1",
      polling.recipients,
      undefined,
      new Date(NOW.getTime() + minutes(2)),
    );
    expect(silent.mark).toHaveBeenCalledWith(
      "default",
      "p1",
      silent.recipients,
      undefined,
      undefined,
    );
  });

  it("succeeds without throwing when notices has no tally", async () => {
    const mark = vi.fn(() => Promise.resolve(true));
    const delivered = vi.fn();
    const recipients = { channel: "c", listeners: ["l"] };
    const noTally = asFixture<PauseStepSite>({
      pauses: { markSentByTenantIdAndPauseId: mark },
      clock: { now: () => NOW },
      notices: { recipientsOf: () => recipients, delivered },
    });

    await markAsked(noTally, pauseOf("p1"), undefined);

    expect(mark).toHaveBeenCalledOnce();
    expect(delivered).toHaveBeenCalledOnce();
  });
});
