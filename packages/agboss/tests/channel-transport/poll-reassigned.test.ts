/**
 * An answer a channel's `poll()` found is checked over the pause as the poll claimed it. A pause assigned to someone else before
 * the answer is written is no longer that question: nothing is recorded, no step runs, and the pause is polled again as it is now.
 */
import { beforeEach, describe, expect } from "vitest";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import { PauseStatus } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import { askedAtPayer } from "../app/fixtures/asked-at-payer.js";
import { asked, AskE2eApplication, resetAsked } from "../app/fixtures/missing-input-ask.fixture.js";
import { until } from "../channels/fixtures/pause-scripts.js";
import { span } from "../flow/fixtures/pause-extension.fixture.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

const file = sqliteFilePerTest();
beforeEach(resetAsked);

const DESK = { actor: { id: "desk" } };

describe("an answer a poll found for the one the pause was assigned to", () => {
  const test = testWith(AskE2eApplication, { storage: "listed" });

  test("is not recorded once the pause is assigned to someone else; that person's is", async ({
    app,
    clock,
    recoverApp,
  }) => {
    const { restarted } = await askedAtPayer(file.path, app, recoverApp, ["AskNoteDto"]);
    const pauseId = asked.sent[0]?.pauseId ?? "";
    const said = (by: string) =>
      ChannelOutcome.replied(JSON.stringify({ note: { note: `from ${by}` } }), {
        actor: { id: by },
      });
    let polls = 0;
    asked.pollOutcome = () => {
      polls += 1;
      return said("desk");
    };
    await restarted.ready();
    const store = restarted.resolve(PausedExecutionRepository);
    const write = store.resolveOnPollByTenantIdAndPauseId.bind(store);
    store.resolveOnPollByTenantIdAndPauseId = async (...call) => {
      store.resolveOnPollByTenantIdAndPauseId = write;
      await restarted.reassignPause({ pauseId, assignees: ["somebody-new"] }, DESK);
      return write(...call);
    };

    await clock.advance(span(minutes(2), seconds(10)));
    await until(
      async () =>
        (await store.findByTenantIdAndPauseId("default", pauseId))?.pollClaimToken === undefined,
    );
    expect(polls).toBe(1);
    // the claim was given back, so the next look asks again: the desk is no assignee any more
    await clock.advance(seconds(30));
    await until(() => polls >= 2);
    expect(asked.paid).toEqual([]);
    const waiting = await store.findByTenantIdAndPauseId("default", pauseId);
    expect(waiting).toMatchObject({ status: PauseStatus.Pending, assignees: ["somebody-new"] });
    expect(waiting?.answer).toBeUndefined();

    asked.pollOutcome = () => said("somebody-new");
    await clock.advance(span(minutes(2), seconds(10)));
    await until(() => asked.paid.length === 1);
    expect(asked.paid).toMatchObject([{ note: { note: "from somebody-new" } }]);
  });
});
