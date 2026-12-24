/**
 * Who may move a pause that names an assignee, or change its deadline: the assignee only, as with the answer — else anyone could
 * name themselves and then approve. The act's own hook of the target decides where there is one. Application code that answers as
 * the system, or an operator, says so with `anyAssignee` and is named all the same.
 */
import { beforeEach, describe, expect } from "vitest";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { PauseStatus } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { resetWorld, ReviewStart, STORES, world } from "./fixtures/channel-answers.fixture.js";

sqliteFilePerTest();
beforeEach(resetWorld);

const APPROVED = { approved: true };
const ANN = { actor: { id: "U-ANN" } };
const BOB = { actor: { id: "U-BOB" } };
const SYSTEM = { actor: { id: "system:nightly" }, anyAssignee: true } as const;

async function reviewedBy(app: TestApp, assignees?: readonly string[]): Promise<string> {
  world.assignees = assignees;
  await execute(app, ReviewStart, { orderId: "o-1" }, { threadId: "review-1" });
  return world.sent.at(-1)?.pauseId ?? "";
}

const pauseIn = (app: TestApp, pauseId: string) =>
  app.resolve(PausedExecutionRepository).findByTenantIdAndPauseId("default", pauseId);

describe.each(STORES)("a pause assigned to Ann on the $store store", ({ application }) => {
  const test = testWith(application, { storage: "listed" });

  test("Bob cannot name himself and then approve", async ({ app }) => {
    const pauseId = await reviewedBy(app, ["U-ANN"]);

    const refused = await app.reassignPause({ pauseId, assignees: ["U-BOB"] }, BOB).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(PauseError.PermissionDenied);
    expect((refused as Error).message).toMatch(/only an assignee may reassign it/u);
    expect((refused as Error).message).not.toMatch(/U-ANN/u);
    await expect(app.resume({ pauseId, decision: APPROVED }, BOB)).rejects.toBeInstanceOf(
      PauseError.PermissionDenied,
    );
    expect(await pauseIn(app, pauseId)).toMatchObject({
      status: PauseStatus.Pending,
      assignees: ["U-ANN"],
    });
    expect(world.shipped).toEqual([]);
  });

  test("Bob cannot change its deadline, Ann can", async ({ app }) => {
    const pauseId = await reviewedBy(app, ["U-ANN"]);
    const before = await pauseIn(app, pauseId);

    for (const timeout of [hours(1), hours(48)])
      await expect(app.setPauseTimeout({ pauseId, timeout }, BOB)).rejects.toThrow(
        /only an assignee may change its deadline/u,
      );
    expect((await pauseIn(app, pauseId))?.expiresAt).toEqual(before?.expiresAt);

    await app.setPauseTimeout({ pauseId, timeout: hours(1) }, ANN);

    expect((await pauseIn(app, pauseId))?.expiresAt).not.toEqual(before?.expiresAt);
  });

  test("a pause that names nobody is moved by anyone", async ({ app }) => {
    const pauseId = await reviewedBy(app);

    await app.setPauseTimeout({ pauseId, timeout: hours(1) }, BOB);
    await app.reassignPause({ pauseId, assignees: ["U-ANN"] }, BOB);

    expect(await pauseIn(app, pauseId)).toMatchObject({ assignees: ["U-ANN"] });
  });

  test("who acts as the system or an operator says so, and is named with what was done", async ({
    app,
  }) => {
    const pauseId = await reviewedBy(app, ["U-ANN"]);
    const unsaid = { actor: SYSTEM.actor };
    await expect(app.resume({ pauseId, decision: APPROVED }, unsaid)).rejects.toBeInstanceOf(
      PauseError.PermissionDenied,
    );

    await app.setPauseTimeout({ pauseId, timeout: hours(1) }, SYSTEM);
    await app.reassignPause({ pauseId, assignees: ["U-EVE"] }, SYSTEM);
    await app.resume({ pauseId, decision: APPROVED }, SYSTEM);

    expect(world.shipped).toEqual(["o-1"]);
    const closed = await pauseIn(app, pauseId);
    expect(closed).toMatchObject({ answer: { actor: SYSTEM.actor } });
    expect(closed?.trail.map(({ action, actor }) => [action, actor?.id])).toEqual([
      ["opened", undefined],
      ["timeout-changed", "system:nightly"],
      ["reassigned", "system:nightly"],
    ]);
  });

  test("the override is true or false, nothing else, and nothing is done with another value", async ({
    app,
  }) => {
    const pauseId = await reviewedBy(app, ["U-ANN"]);
    const odd = { ...BOB, anyAssignee: "yes" } as never;

    for (const act of [
      () => app.resume({ pauseId, decision: APPROVED }, odd),
      () => app.enqueueResume({ pauseId, decision: APPROVED }, odd),
      () => app.reassignPause({ pauseId, assignees: ["U-BOB"] }, odd),
      () => app.setPauseTimeout({ pauseId, timeout: hours(1) }, odd),
    ])
      await expect(act()).rejects.toBeInstanceOf(ValidationError.DtoInvalid);
    await expect(
      app.resume({ pauseId, decision: APPROVED }, { ...BOB, anyAssignee: false }),
    ).rejects.toBeInstanceOf(PauseError.PermissionDenied);
    expect(await pauseIn(app, pauseId)).toMatchObject({ status: PauseStatus.Pending });
  });
});
