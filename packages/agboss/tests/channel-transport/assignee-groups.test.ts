/**
 * #1520: a pause for a declared group (`{ group }`) or for people of one organisation (`orgId`). Only what the pause's channel
 * verified makes a member: nothing an application, a request's body or a copy of the actor says does. A pause its channel could
 * never verify anybody for fails at the ask instead of waiting for nobody.
 */
import { beforeEach, describe, expect } from "vitest";
import { findChannelPauses, verifiedActor } from "../../src/channel-transport.js";
import type { PauseActor, PauseAssignee } from "../../src/channels/pause-contexts.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { ExecutionStatus, PauseStatus } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { until } from "../channels/fixtures/pause-scripts.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  resetWorld,
  ReviewStart,
  ReviewTenantedApplication,
  STORES,
  world,
} from "./fixtures/channel-answers.fixture.js";

sqliteFilePerTest();
beforeEach(resetWorld);

const APPROVED = { approved: true };
const DESK = "-1001234567890";
const ANN = { id: "U-ANN" };
const CHANNEL = "review-channel";

async function reviewedBy(app: TestApp, assignees: readonly PauseAssignee[] | undefined) {
  world.assignees = assignees;
  const paused = await execute(app, ReviewStart, { orderId: "o-1" }, { threadId: "review-1" });
  expect(paused.status).toBe(ExecutionStatus.Paused);
  return world.sent.at(-1)?.pauseId ?? "";
}

const errorOf = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

describe.each(STORES)("a pause for a group on the $store store", ({ application }) => {
  const test = testWith(application, { storage: "listed" });

  test("takes the answer of a person its channel verified in the group, by either call", async ({
    app,
  }) => {
    world.verifies = { groups: true };
    const pauseId = await reviewedBy(app, [{ group: DESK }, "U-BOB"]);

    expect(world.sent[0]).toMatchObject({ assignees: ["U-BOB"], assigneeGroups: [DESK] });
    const [found] = (await findChannelPauses(app, { channel: CHANNEL, pauseId })).items;
    expect(found).toMatchObject({ assigneeGroups: [DESK] });
    expect(found).not.toHaveProperty("assignees");

    await app.resume(
      { pauseId, decision: APPROVED },
      { actor: verifiedActor(ANN, { groups: ["-7", DESK] }) },
    );
    expect(world.shipped).toEqual(["o-1"]);
  });

  test("refuses everybody nobody verified in it, whatever they or the application say", async ({
    app,
  }) => {
    world.verifies = { groups: true };
    const pauseId = await reviewedBy(app, [{ group: DESK }]);
    const member = verifiedActor(ANN, { groups: [DESK] });

    const claims: readonly PauseActor[] = [
      ANN,
      // the group's id as a person's
      { id: DESK },
      // what a request's body or an application may write
      { ...ANN, groups: [DESK] } as PauseActor,
      { ...ANN, assigneeGroups: [DESK] } as PauseActor,
      { ...member },
      JSON.parse(JSON.stringify(member)) as PauseActor,
      verifiedActor(ANN, { groups: [] }),
      verifiedActor(ANN, { groups: ["-7"] }),
    ];
    for (const actor of claims)
      for (const call of [
        () => app.enqueueResume({ pauseId, decision: APPROVED }, { actor }),
        () => app.reassignPause({ pauseId, assignees: [ANN.id] }, { actor }),
      ])
        expect(await errorOf(call())).toBeInstanceOf(PauseError.PermissionDenied);

    const [waiting] = (await findChannelPauses(app, { channel: CHANNEL, pauseId })).items;
    expect(waiting?.status).toBe(PauseStatus.Pending);
    await app.enqueueResume({ pauseId, decision: APPROVED }, { actor: member });
    await until(() => world.shipped.length === 1);
  });

  test("a member hands it on: to another group, told with the one before; then a person's only", async ({
    app,
  }) => {
    world.verifies = { groups: true };
    const pauseId = await reviewedBy(app, [{ group: DESK }]);
    const member = verifiedActor(ANN, { groups: [DESK] });

    const moved = await app.reassignPause(
      { pauseId, assignees: [{ group: "-9" }] },
      { actor: member },
    );

    expect(moved).toMatchObject({ assigneeGroups: ["-9"] });
    await until(() => world.reassigned.length === 1);
    expect(world.reassigned[0]).toMatchObject({
      assigneeGroups: ["-9"],
      previousAssigneeGroups: [DESK],
    });
    const listed = (await app.listPauses({ pauseId })).items[0];
    expect(listed?.assigneeGroups).toBeDefined();
    expect(listed?.trail.map((entry) => entry.action)).toEqual(["opened", "reassigned"]);
    const late = errorOf(app.resume({ pauseId, decision: APPROVED }, { actor: member }));
    expect(await late).toBeInstanceOf(PauseError.PermissionDenied);
  });

  test.for([
    ["a group", [{ group: DESK }], undefined, /name a group, which channel review-channel/],
    ["a group", [{ group: DESK }], { orgs: true }, /name a group, which channel review-channel/],
    ["an orgId", [{ id: "U-ANN", orgId: "T1" }], undefined, /name an orgId, which channel/],
    ["an orgId", [{ group: DESK, orgId: "T1" }], { groups: true }, /name an orgId, which channel/],
    [
      "another workspace's orgId",
      [{ id: "U-ANN", orgId: "T1" }],
      { orgId: "T2" },
      /of another organisation than the one channel review-channel serves/,
    ],
    ["nobody (an empty list)", [], undefined, /its assign gave a bad list/],
  ] as const)(
    "assigning %s through a channel that verifies %j fails the step: nothing is sent, no pause waits",
    async ([, assignees, verifies, message], { app }) => {
      world.assignees = assignees;
      world.verifies = verifies;

      const failed = await errorOf(
        execute(app, ReviewStart, { orderId: "o-1" }, { threadId: "review-1" }),
      );

      expect(String((failed as Error & { cause?: unknown }).cause ?? failed)).toMatch(message);
      expect(world.sent).toEqual([]);
      expect((await findChannelPauses(app, { channel: CHANNEL })).items).toEqual([]);
    },
  );

  test("a reassignment to a group the channel does not verify is refused, the pause as it was", async ({
    app,
  }) => {
    const pauseId = await reviewedBy(app, ["U-ANN"]);

    const refused = await errorOf(
      app.reassignPause({ pauseId, assignees: [{ group: DESK }] }, { actor: ANN }),
    );

    expect(refused).toBeInstanceOf(PauseError.IncompatibleTarget);
    expect((refused as Error).message).toMatch(/name a group, which channel review-channel/);
    await app.resume({ pauseId, decision: APPROVED }, { actor: ANN });
    expect(world.shipped).toEqual(["o-1"]);
  });
});

describe.each(STORES)("a pause of one organisation on the $store store", ({ application }) => {
  const test = testWith(application, { storage: "listed" });
  const of = (orgId: string | undefined): PauseActor =>
    orgId === undefined ? ANN : { ...ANN, orgId };

  test("the same id of another organisation, or of none, is another person; it holds after a reassignment that names none", async ({
    app,
  }) => {
    world.verifies = { orgs: true, groups: true };
    const pauseId = await reviewedBy(app, [{ id: "U-ANN", orgId: "T1" }, { group: "C-1" }]);
    expect(world.sent[0]).toMatchObject({ assigneeOrgId: "T1" });
    const answer = (actor: PauseActor) => app.resume({ pauseId, decision: APPROVED }, { actor });

    const strangers = [
      of(undefined),
      of("T2"),
      verifiedActor({ id: "U-EVE", orgId: "T2" }, { groups: ["C-1"] }),
    ];
    for (const actor of strangers)
      expect(await errorOf(answer(actor))).toBeInstanceOf(PauseError.PermissionDenied);

    await app.reassignPause({ pauseId, assignees: ["U-BOB"] }, { actor: of("T1") });
    expect(await errorOf(answer({ id: "U-BOB" }))).toBeInstanceOf(PauseError.PermissionDenied);
    await answer({ id: "U-BOB", orgId: "T1" });
    expect(world.shipped).toEqual(["o-1"]);
  });

  test("a channel that serves one organisation holds everybody to it, on a pause for nobody in particular too; an operator says so", async ({
    app,
  }) => {
    world.verifies = { orgId: "T1" };
    const pauseId = await reviewedBy(app, undefined);
    const calls = (actor: PauseActor) => [
      () => app.resume({ pauseId, decision: APPROVED }, { actor }),
      () => app.enqueueResume({ pauseId, reply: "yes" }, { actor }),
      () => app.reassignPause({ pauseId, assignees: ["U-EVE"] }, { actor }),
    ];

    for (const actor of [of(undefined), of("T2")])
      for (const call of calls(actor))
        expect(await errorOf(call())).toBeInstanceOf(PauseError.PermissionDenied);

    await app.resume(
      { pauseId, decision: APPROVED },
      { actor: { id: "operator" }, anyAssignee: true },
    );
    expect(world.shipped).toEqual(["o-1"]);
  });
});

describe("a lookup in an application of many tenants", () => {
  const test = testWith(ReviewTenantedApplication);

  test("names its tenant, or asks for every tenant's: a tenant left out by mistake reads nobody's", async ({
    app,
  }) => {
    for (const tenantId of ["acme", "beta"])
      await execute(
        app,
        ReviewStart,
        { orderId: `o-${tenantId}` },
        { threadId: "review-1", tenant: { tenantId } },
      );
    const owners = async (query: { readonly tenantId?: string; readonly allTenants?: true }) =>
      (await findChannelPauses(app, { channel: CHANNEL, ...query })).items.map(
        (one) => one.tenantId,
      );

    const missing = await errorOf(owners({}));
    expect(missing).toBeInstanceOf(ValidationError.TenantRequired);
    expect((missing as Error).message).toMatch(/findChannelPauses|tenantId/);
    expect(await owners({ tenantId: "beta" })).toEqual(["beta"]);
    expect(await owners({ allTenants: true })).toEqual(["acme", "beta"]);
  });
});
