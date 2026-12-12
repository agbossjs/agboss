/**
 * #1565 AC1: every notice a channel is told carries the pause's `externalRef` — the delivery ref its `send` returned — so a
 * pod that did not send the card finds it from the event alone. A pause that has none (or an empty one) is told with no
 * `externalRef` key: never a guess, never an empty string for the channel to look up.
 */
import { describe, expect, it } from "vitest";
import {
  channelClosedOf,
  channelExpiringOf,
  channelNotTakenOf,
} from "../../src/app/pause-notices.js";
import { channelJoinFailedOf } from "../../src/app/pause-join-notices.js";
import { channelReassignedOf } from "../../src/app/pause-reassigned-events.js";
import { referencedOf } from "../../src/app/pause-notice-shape.js";
import { channelTimeoutChangedOf } from "../../src/app/pause-timeout-events.js";
import { PauseNoticeKind, type PauseNotice } from "../../src/infrastructure/pause-notices.js";
import {
  PauseClosedReason,
  PauseResolution,
  PauseStatus,
  type PauseRecord,
} from "../../src/infrastructure/pause-record.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";

const AT = new Date("2026-01-05T10:00:00.000Z");
const LATER = new Date("2026-01-06T10:00:00.000Z");

const answered = (externalRef: string | undefined): PauseRecord => {
  const { externalRef: _dropped, ...rest } = pauseOf("p-1");
  return {
    ...rest,
    ...(externalRef === undefined ? {} : { externalRef }),
    status: PauseStatus.Resolved,
    isSent: true,
    resolution: PauseResolution.Replied,
    answer: { decision: { approved: true }, actor: { id: "manager-17" } },
  };
};

const notice = (facts: Partial<PauseNotice>): PauseNotice => ({
  seq: 1,
  kind: PauseNoticeKind.Closed,
  writtenAt: AT,
  ...facts,
});

const sourcesOf = (pause: PauseRecord, one: PauseNotice) => ({
  pause,
  notice: one,
  deliveryId: "d-1",
  masked: (value: unknown): Promise<unknown> => Promise.resolve(value),
});

/** Every notice kind a channel hears, built for `pause`. */
const eventsOf = async (pause: PauseRecord): Promise<Record<string, object>> => ({
  closed: await channelClosedOf(
    sourcesOf(pause, notice({ reason: PauseClosedReason.Answered, closedAt: AT })),
  ),
  answerNotTaken: await channelNotTakenOf(
    sourcesOf(
      pause,
      notice({ kind: PauseNoticeKind.AnswerNotTaken, reason: PauseClosedReason.TreeEnded }),
    ),
  ),
  timeoutChanged: channelTimeoutChangedOf(
    sourcesOf(pause, notice({ kind: PauseNoticeKind.TimeoutChanged, expiresAt: LATER })),
  ),
  expiring: channelExpiringOf(
    sourcesOf(pause, notice({ kind: PauseNoticeKind.Expiring, expiresAt: LATER })),
  ),
  joinFailed: channelJoinFailedOf(
    sourcesOf(
      pause,
      notice({
        kind: PauseNoticeKind.JoinFailed,
        launch: "e:n:1",
        errorCode: "step.pause-expired",
      }),
    ),
  ),
  reassigned: channelReassignedOf(sourcesOf(pause, notice({ kind: PauseNoticeKind.Reassigned }))),
});

describe("#1565: the externalRef a channel is told", () => {
  it("every notice kind carries the pause's externalRef", async () => {
    const events = await eventsOf(answered("card-17"));

    expect(Object.keys(events)).toHaveLength(6);
    for (const [kind, event] of Object.entries(events))
      expect(event, kind).toHaveProperty("externalRef", "card-17");
  });

  it("a pause with no externalRef is told with no key at all", async () => {
    const events = await eventsOf(answered(undefined));

    for (const [kind, event] of Object.entries(events))
      expect(Object.keys(event), kind).not.toContain("externalRef");
  });

  it("an empty externalRef is no ref: nothing for the channel to look up", async () => {
    const events = await eventsOf(answered(""));

    for (const [kind, event] of Object.entries(events))
      expect(Object.keys(event), kind).not.toContain("externalRef");
    expect(referencedOf(answered(""))).toStrictEqual({});
    expect(referencedOf(answered("x"))).toStrictEqual({ externalRef: "x" });
  });
});
