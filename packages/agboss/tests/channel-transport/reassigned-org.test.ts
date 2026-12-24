/**
 * #1520: the workspace a pause is for stays with it wherever it is moved. The same user id in another workspace is another
 * person, so a move that names no organisation keeps it, one to a channel that cannot verify it is refused, and only a call
 * that says so drops or changes it.
 */
import { beforeEach, describe, expect } from "vitest";
import type { PauseActor } from "../../src/channels/pause-contexts.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import type { ReassignPauseRequest } from "../../src/app/reassign-types.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import {
  BoardChannel,
  desk,
  DeskApplication,
  DeskStart,
  LeadTask,
  resetDesk,
} from "./fixtures/other-builds.fixture.js";

beforeEach(resetDesk);
const test = testWith(DeskApplication);

const APPROVED = { approved: true };
const ANN: PauseActor = { id: "U-ANN", orgId: "T1" };
const ORGS = { orgs: true };
const ALL = { chat: ORGS, board: ORGS, lead: ORGS };

async function askedOfT1(app: TestApp): Promise<string> {
  desk.assignees = [{ id: "U-ANN", orgId: "T1" }];
  await execute(app, DeskStart, { orderId: "o-1" }, { threadId: "desk-1" });
  return desk.sent.at(-1)?.pauseId ?? "";
}

const errorOf = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

/** The pause as it waits after the move `to` says: the new one's id when it was replaced. */
async function movedTo(app: TestApp, to: Omit<ReassignPauseRequest, "pauseId">): Promise<string> {
  const pauseId = await askedOfT1(app);
  await app.reassignPause({ pauseId, ...to }, { actor: ANN });
  return desk.sent.at(-1)?.pauseId ?? "";
}

const answer = (app: TestApp, pauseId: string, actor?: PauseActor) =>
  app.resume({ pauseId, decision: APPROVED }, actor === undefined ? {} : { actor });

describe("a move that names no organisation keeps the pause's", () => {
  test.for([
    ["the same channel", { assignees: ["U-BOB"] }],
    ["another channel", { channel: BoardChannel, assignees: ["U-BOB"] }],
    ["another target, for whom the call names", { target: LeadTask, assignees: ["U-BOB"] }],
  ] as const)("to %s: the same id of another workspace is refused", async ([, to], { app }) => {
    desk.verifies = ALL;
    const pauseId = await movedTo(app, to);

    for (const actor of [{ id: "U-BOB", orgId: "T2" }, { id: "U-BOB" }])
      expect(await errorOf(answer(app, pauseId, actor))).toBeInstanceOf(
        PauseError.PermissionDenied,
      );
    await answer(app, pauseId, { id: "U-BOB", orgId: "T1" });
  });

  test.for([
    ["another target, whose assign names a person of no organisation", ["U-LEE"], "U-LEE"],
    ["another target that names nobody", undefined, "U-ANYONE"],
  ] as const)("to %s", async ([, leads, id], { app }) => {
    desk.verifies = ALL;
    desk.leads = leads;
    const pauseId = await movedTo(app, { target: LeadTask });

    expect(desk.sent.at(-1)).toMatchObject({ channel: "lead", orgId: "T1" });
    for (const actor of [{ id, orgId: "T2" }, { id }, undefined])
      expect(await errorOf(answer(app, pauseId, actor))).toBeInstanceOf(
        PauseError.PermissionDenied,
      );
    await answer(app, pauseId, { id, orgId: "T1" });
  });

  test("released to nobody in particular: anybody of that organisation, and nobody else", async ({
    app,
  }) => {
    desk.verifies = ALL;
    const pauseId = await movedTo(app, { assignees: [] });

    for (const actor of [{ id: "U-EVE", orgId: "T2" }, { id: "U-EVE" }, undefined])
      expect(await errorOf(answer(app, pauseId, actor))).toBeInstanceOf(
        PauseError.PermissionDenied,
      );
    await answer(app, pauseId, { id: "U-EVE", orgId: "T1" });
  });
});

describe("a move to a channel that cannot verify the organisation", () => {
  test.for([
    ["another channel", { channel: BoardChannel, assignees: ["U-BOB"] }],
    ["another channel, for the same persons", { channel: BoardChannel }],
    ["another target", { target: LeadTask }],
  ] as const)("%s: refused, the pause as it was", async ([, to], { app }) => {
    desk.verifies = { chat: ORGS };
    const pauseId = await askedOfT1(app);

    const refused = await errorOf(app.reassignPause({ pauseId, ...to }, { actor: ANN }));

    expect(refused).toBeInstanceOf(PauseError.IncompatibleTarget);
    expect((refused as Error).message).toMatch(/orgId.*does not verify.*anyOrg/);
    expect(desk.sent).toHaveLength(1);
    await answer(app, pauseId, ANN);
  });

  test("the next channel's own organisation holds for whom the target's assign names again", async ({
    app,
  }) => {
    desk.verifies = { chat: { orgId: "T1" }, board: { orgId: "T2" } };
    desk.assignees = ["U-ANN"];
    await execute(app, DeskStart, { orderId: "o-1" }, { threadId: "desk-1" });
    const pauseId = desk.sent.at(-1)?.pauseId ?? "";

    await app.reassignPause({ pauseId, channel: BoardChannel }, { actor: ANN });

    const moved = desk.sent.at(-1)?.pauseId ?? "";
    expect(await errorOf(answer(app, moved, ANN))).toBeInstanceOf(PauseError.PermissionDenied);
  });
});

describe("dropping or changing it is said", () => {
  test("an orgId of the new list changes it", async ({ app }) => {
    desk.verifies = ALL;
    const pauseId = await movedTo(app, { assignees: [{ id: "U-BOB", orgId: "T2" }] });
    const old = errorOf(answer(app, pauseId, { id: "U-BOB", orgId: "T1" }));
    expect(await old).toBeInstanceOf(PauseError.PermissionDenied);
    await answer(app, pauseId, { id: "U-BOB", orgId: "T2" });
  });

  test("anyOrg drops it, through a channel that verifies none too", async ({ app }) => {
    desk.verifies = { chat: ORGS };
    const pauseId = await movedTo(app, {
      channel: BoardChannel,
      assignees: ["U-BOB"],
      anyOrg: true,
    });
    expect(desk.sent.at(-1)).not.toHaveProperty("orgId");
    await answer(app, pauseId, { id: "U-BOB" });
  });

  test.for([
    ["an orgId and anyOrg at once", { assignees: [{ id: "U-BOB", orgId: "T2" }], anyOrg: true }],
    ["an anyOrg that is no boolean", { assignees: ["U-BOB"], anyOrg: "yes" as never }],
  ] as const)("%s is refused", async ([, to], { app }) => {
    desk.verifies = ALL;
    const pauseId = await askedOfT1(app);
    expect(await errorOf(app.reassignPause({ pauseId, ...to }, { actor: ANN }))).toBeInstanceOf(
      ValidationError.DtoInvalid,
    );
  });
});
