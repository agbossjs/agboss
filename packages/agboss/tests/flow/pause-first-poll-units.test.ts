/**
 * #1492: the first poll of a pause whose `send` returned — the interval after now, or where the outcome says, held to the
 * limits; a hint that is no finite positive duration is told (`pause.poll-invalid-outcome`, naming the channel, no value)
 * and the interval is used; a channel that is never polled has none and is told nothing.
 */
import { describe, expect, it, vi } from "vitest";
import { firstPollOf } from "../../src/flow/runtime/pause-first-poll.js";
import type { PauseChannel } from "../../src/flow/runtime/pause-channel.js";
import { minutes, seconds, type Milliseconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const NOW = new Date("2026-01-05T11:00:00.000Z");

const channel = (polls: boolean): PauseChannel =>
  asFixture<PauseChannel>({
    name: "ci-channel",
    sender: polls ? { send: vi.fn(), poll: vi.fn() } : { send: vi.fn() },
    pollInterval: minutes(2),
    maxPollInterval: minutes(10),
  });

function site() {
  const warn = vi.fn();
  return { site: { clock: { now: () => NOW }, log: { warn } }, warn };
}

const after = (by: Milliseconds): Date => new Date(NOW.getTime() + by);

describe("#1492 firstPollOf", () => {
  it("is the interval after now; the hint of the outcome held to [5 s, ceiling] when it is one", () => {
    const at = site();

    expect(
      firstPollOf(asFixture<Parameters<typeof firstPollOf>[0]>(at.site), channel(true)),
    ).toEqual(after(minutes(2)));
    for (const [hint, expected] of [
      [minutes(1), minutes(1)],
      [seconds(1), seconds(5)],
      [minutes(60), minutes(10)],
    ] as const)
      expect(
        firstPollOf(asFixture<Parameters<typeof firstPollOf>[0]>(at.site), channel(true), hint),
      ).toEqual(after(expected));
    expect(at.warn).not.toHaveBeenCalled();
  });

  it("a hint that is no finite positive duration is told, naming the channel and no value, and the interval is used", () => {
    const at = site();

    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "1m"])
      expect(
        firstPollOf(asFixture<Parameters<typeof firstPollOf>[0]>(at.site), channel(true), bad),
      ).toEqual(after(minutes(2)));

    expect(at.warn).toHaveBeenCalledTimes(5);
    expect(at.warn).toHaveBeenCalledWith(
      "pause.poll-invalid-outcome",
      "channel ci-channel: nextPollIn of send() is no finite positive duration; its pollInterval is used",
    );
  });

  it("a channel that is never polled, or none (an owner's pause), has no first poll and a bad hint is not told", () => {
    const at = site();
    const asSite = asFixture<Parameters<typeof firstPollOf>[0]>(at.site);

    expect(firstPollOf(asSite, channel(false))).toBeUndefined();
    expect(firstPollOf(asSite, undefined, Number.NaN)).toBeUndefined();
    expect(firstPollOf(asSite, channel(false), Number.NaN)).toBeUndefined();
    // a site with no log tells nobody and fails nothing
    expect(
      firstPollOf(
        asFixture<Parameters<typeof firstPollOf>[0]>({ clock: { now: () => NOW } }),
        channel(true),
        Number.NaN,
      ),
    ).toEqual(after(minutes(2)));
  });
});
