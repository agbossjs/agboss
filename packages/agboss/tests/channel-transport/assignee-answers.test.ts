/**
 * Who may answer a pause that names an assignee: only one of them, by the framework's own rule and so for every channel. Anyone
 * else is refused before the answer is read, and the pause waits on. A target's `permitAnswer` alone decides where it has one.
 */
import { beforeEach, describe, expect } from "vitest";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionStatus, PauseStatus } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { resetWorld, ReviewStart, STORES, world } from "./fixtures/channel-answers.fixture.js";

sqliteFilePerTest();
beforeEach(resetWorld);

const APPROVED = { approved: true };
const ANN = { actor: { id: "U-ANN" } };
const BOB = { actor: { id: "U-BOB" } };

async function reviewedBy(app: TestApp, assignees: readonly string[] | undefined) {
  world.assignees = assignees;
  const paused = await execute(app, ReviewStart, { orderId: "o-1" }, { threadId: "review-1" });
  expect(paused.status).toBe(ExecutionStatus.Paused);
  return world.sent.at(-1)?.pauseId ?? "";
}

const pauseIn = (app: TestApp, pauseId: string) =>
  app.resolve(PausedExecutionRepository).findByTenantIdAndPauseId("default", pauseId);

describe.each(STORES)("a pause that names assignees on the $store store", ({ application }) => {
  const test = testWith(application, { storage: "listed" });

  test("somebody else's click and reply are refused by every way in, the pause pending; an assignee's is taken", async ({
    app,
  }) => {
    const pauseId = await reviewedBy(app, ["U-ANN", "U-EVE"]);

    for (const answer of [
      () => app.resume({ pauseId, decision: APPROVED }, BOB),
      () => app.enqueueResume({ pauseId, decision: APPROVED }, BOB),
      // refused before it is read: this task has no interpreter, and Bob is not told so
      () => app.enqueueResume({ pauseId, reply: "ship it" }, BOB),
      () => app.enqueueResume({ pauseId, decision: { approved: "?" } }, BOB),
      () => app.resume({ pauseId, decision: APPROVED }, { actor: { id: "u-ann" } }),
    ]) {
      const refused = await answer().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(PauseError.PermissionDenied);
      // no assignee is named to the person refused
      expect((refused as Error).message).not.toMatch(/U-ANN|U-EVE/u);
    }
    expect(await pauseIn(app, pauseId)).toMatchObject({ status: PauseStatus.Pending });
    expect(world.shipped).toEqual([]);

    await app.resume({ pauseId, decision: APPROVED }, ANN);

    expect(world.shipped).toEqual(["o-1"]);
  });

  test("a pause that names nobody is answered by anyone", async ({ app }) => {
    const pauseId = await reviewedBy(app, undefined);

    await app.resume({ pauseId, decision: APPROVED }, BOB);

    expect(world.shipped).toEqual(["o-1"]);
  });

  test("a reassignment moves the right to answer", async ({ app }) => {
    const pauseId = await reviewedBy(app, ["U-ANN"]);

    // the same target and channel: the pause moves in place, under its id
    await app.reassignPause({ pauseId, assignees: ["U-BOB"] }, ANN);

    await expect(app.enqueueResume({ pauseId, decision: APPROVED }, ANN)).rejects.toBeInstanceOf(
      PauseError.PermissionDenied,
    );
    await app.resume({ pauseId, decision: APPROVED }, BOB);
    expect(world.shipped).toEqual(["o-1"]);
  });
});
