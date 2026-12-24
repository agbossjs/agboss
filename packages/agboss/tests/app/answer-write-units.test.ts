/**
 * #267, #1492: what the store is asked to record of an answer — a person's reply or a channel's own decision as one
 * compare-and-set over the pause as its permit was asked (`seenOf`); the answer a channel's `poll()` found as the one fenced
 * by the token of its claim, which it must have: without one nothing is written.
 */
import { describe, expect, it, vi } from "vitest";
import { recordedOnStore, type AnswerWrite } from "../../src/app/answer-write.js";
import { NO_RECIPIENTS } from "../../src/infrastructure/pause-notices.js";
import { PauseResolution } from "../../src/infrastructure/pause-record.js";
import { seenOf } from "../../src/infrastructure/pause-seen.js";
import { APPROVED_BY_MANAGER, pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { asFixture } from "../helpers/as-fixture.js";

const AT = new Date("2026-01-05T11:00:00.000Z");

function store() {
  const resolve = vi.fn(() => Promise.resolve(undefined));
  const resolveOnPoll = vi.fn(() => Promise.resolve(undefined));
  return {
    resolve,
    resolveOnPoll,
    pauses: asFixture<Parameters<typeof recordedOnStore>[0]>({
      resolveByTenantIdAndPauseId: resolve,
      resolveOnPollByTenantIdAndPauseId: resolveOnPoll,
    }),
  };
}

const write = (source: PauseResolution, claimToken?: string): AnswerWrite => ({
  pause: pauseOf("p1"),
  answer: APPROVED_BY_MANAGER,
  at: AT,
  recipients: NO_RECIPIENTS,
  source,
  claimToken,
});

describe("#1492 recordedOnStore", () => {
  it("a person's reply and a channel's decision are the permit-guarded resolve: over the pause as it was seen, no claim", async () => {
    for (const source of [PauseResolution.Replied, PauseResolution.Decided]) {
      const { pauses, resolve, resolveOnPoll } = store();

      await recordedOnStore(pauses, write(source, "ignored"));

      expect(resolve).toHaveBeenCalledWith(
        "default",
        "p1",
        APPROVED_BY_MANAGER,
        AT,
        NO_RECIPIENTS,
        seenOf(pauseOf("p1")),
        undefined,
      );
      expect(resolveOnPoll).not.toHaveBeenCalled();
    }
  });

  it("an answer the workers continue the tree with tells the store so (#1614)", async () => {
    const { pauses, resolve } = store();

    await recordedOnStore(pauses, { ...write(PauseResolution.Replied), isForWorkers: true });

    expect(resolve).toHaveBeenCalledWith(
      "default",
      "p1",
      APPROVED_BY_MANAGER,
      AT,
      NO_RECIPIENTS,
      seenOf(pauseOf("p1")),
      true,
    );
  });

  it("a poll's answer is the claim-fenced write under the token of its claim, over the pause as it was seen, never the resolve — with who gave it (#1520)", async () => {
    const { pauses, resolve, resolveOnPoll } = store();

    await recordedOnStore(pauses, write(PauseResolution.DecidedOnPoll, "token-1"));

    expect(resolveOnPoll).toHaveBeenCalledWith(
      "default",
      "p1",
      APPROVED_BY_MANAGER,
      AT,
      NO_RECIPIENTS,
      "token-1",
      APPROVED_BY_MANAGER.actor,
      seenOf(pauseOf("p1")),
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  it("a poll's answer that names no one hands the store no actor (#1520)", async () => {
    const { pauses, resolveOnPoll } = store();

    await recordedOnStore(pauses, {
      ...write(PauseResolution.DecidedOnPoll, "token-1"),
      answer: { decision: { approved: true }, actor: undefined },
    });

    expect(resolveOnPoll).toHaveBeenCalledWith(
      "default",
      "p1",
      { decision: { approved: true }, actor: undefined },
      AT,
      NO_RECIPIENTS,
      "token-1",
      undefined,
      seenOf(pauseOf("p1")),
    );
  });

  it("a poll's answer with no claim token writes nothing: it is a bug of the caller", () => {
    const { pauses, resolve, resolveOnPoll } = store();

    expect(() => recordedOnStore(pauses, write(PauseResolution.DecidedOnPoll))).toThrow(
      "unreachable: a poll's answer is recorded under its claim",
    );
    expect(resolve).not.toHaveBeenCalled();
    expect(resolveOnPoll).not.toHaveBeenCalled();
  });
});
