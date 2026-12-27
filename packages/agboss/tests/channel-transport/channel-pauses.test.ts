/**
 * A chat or message id reads as a phone number to a PII policy, so `app.listPauses` shows a pause's `externalRef` masked
 * and a channel that compares it there never finds its own message. `findChannelPauses` gives it as `send` returned it;
 * every operator read, listener event and record stays masked.
 */
import { erasedOn } from "../helpers/erased.js";
import { beforeEach, describe, expect, vi } from "vitest";
import { attachChannelSeam } from "../../src/app/channel-seam.js";
import { findChannelPauses } from "../../src/channel-transport.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { PauseStatus, ValidationError } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  resetWorld,
  ReviewChannel,
  ReviewStart,
  ReviewTenantedApplication,
  STORES,
  world,
} from "./fixtures/channel-answers.fixture.js";

sqliteFilePerTest();
beforeEach(resetWorld);

const SLACK_REF = "C0123456789:1767603600.123456";
const TELEGRAM_REF = "-1001234567890:42";

/** Opens a review whose card is `externalRef`; the id its channel was sent. */
async function reviewed(
  app: TestApp,
  orderId: string,
  externalRef: string | undefined,
): Promise<string> {
  world.externalRef = externalRef;
  await execute(app, ReviewStart, { orderId }, { threadId: `review-${orderId}` });
  return world.sent.at(-1)?.pauseId ?? "";
}

describe.each(STORES)("findChannelPauses on the $store store", ({ application }) => {
  const test = testWith(application, { storage: "listed" });
  const channel = "review-channel";

  test.for([SLACK_REF, TELEGRAM_REF])(
    "finds the pause of the message %s under a policy that masks phones; the operator's listing stays masked",
    async (ref, { app }) => {
      const pauseId = await reviewed(app, "o-1", ref);
      await reviewed(app, "o-2", `${ref}9`);

      const byRef = await findChannelPauses(app, { channel, externalRef: ref });
      const byId = await findChannelPauses(app, { channel, pauseId });

      expect(byRef.items).toEqual([
        {
          pauseId,
          tenantId: "default",
          status: PauseStatus.Pending,
          kind: "external-task",
          target: "review-external-task",
          channel: "review-channel",
          externalRef: ref,
          askedAt: expect.any(Date) as unknown,
          expiresAt: expect.any(Date) as unknown,
        },
      ]);
      expect(byId.items).toEqual(byRef.items);
      const listed = await app.listPauses({ pauseId, includePauseIds: true });
      expect(listed.items).toHaveLength(1);
      expect(JSON.stringify(listed)).not.toContain(ref);
    },
  );

  test("a closed pause is found by its id only: a click on it is told apart from a click on nothing", async ({
    app,
  }) => {
    const pauseId = await reviewed(app, "o-1", SLACK_REF);
    await app.resume({ pauseId, decision: { approved: true } }, { actor: { id: "U1" } });

    const [closed] = (await findChannelPauses(app, { channel, pauseId })).items;
    expect(closed?.status).toBe(PauseStatus.Taken);
    expect((await findChannelPauses(app, { channel, externalRef: SLACK_REF })).items).toEqual([]);
    expect((await findChannelPauses(app, { channel, pauseId: "no-such-pause" })).items).toEqual([]);
  });

  test("a closed pause is found by its message when that is asked for, beside an open one of the same message", async ({
    app,
  }) => {
    const pauseId = await reviewed(app, "o-1", SLACK_REF);
    await app.resume({ pauseId, decision: { approved: true } }, { actor: { id: "U1" } });
    const query = { channel, externalRef: SLACK_REF, anyStatus: true } as const;

    const closed = (await findChannelPauses(app, query)).items;
    expect(closed.map((one) => [one.pauseId, one.status])).toEqual([[pauseId, PauseStatus.Taken]]);
    const open = await reviewed(app, "o-2", SLACK_REF);
    const both = (await findChannelPauses(app, query)).items;
    expect(both.map((one) => one.pauseId)).toEqual([pauseId, open]);
    for (const elsewhere of [
      { ...query, channel: "another-channel" },
      { ...query, tenantId: "another-tenant" },
      { ...query, externalRef: TELEGRAM_REF },
    ])
      expect((await findChannelPauses(app, elsewhere)).items).toEqual([]);
    const withoutRef = findChannelPauses(app, { channel, anyStatus: true });
    await expect(withoutRef).rejects.toMatchObject({
      dto: "ChannelPauseQuery",
      issues: [
        {
          path: "anyStatus",
          reason: "name the message (externalRef) whose closed pauses are looked for",
        },
      ],
    });
    await expect(withoutRef).rejects.toBeInstanceOf(ValidationError.DtoInvalid);
  });

  test("an erased thread leaves no closed pause to find, by its message or its id", async ({
    app,
  }) => {
    const erased = await reviewed(app, "o-1", SLACK_REF);
    await app.resume({ pauseId: erased, decision: { approved: true } }, { actor: { id: "U1" } });
    const kept = await reviewed(app, "o-2", SLACK_REF);
    await app.resume({ pauseId: kept, decision: { approved: true } }, { actor: { id: "U1" } });
    const query = { channel, externalRef: SLACK_REF, anyStatus: true } as const;
    expect((await findChannelPauses(app, query)).items).toHaveLength(2);

    await erasedOn(app, { threadId: "review-o-1" });

    const left = (await findChannelPauses(app, query)).items;
    expect(left.map((one) => one.pauseId)).toEqual([kept]);
    expect((await findChannelPauses(app, { channel, pauseId: erased })).items).toEqual([]);
  });

  test("two open pauses of one message both come back: the channel answers neither", async ({
    app,
  }) => {
    await reviewed(app, "o-1", SLACK_REF);
    await reviewed(app, "o-2", SLACK_REF);

    expect((await findChannelPauses(app, { channel, externalRef: SLACK_REF })).items).toHaveLength(
      2,
    );
  });

  test("a channel's open pauses page by page, by the class or the name; another tenant's or channel's are left out", async ({
    app,
  }) => {
    const ids = [
      await reviewed(app, "o-1", SLACK_REF),
      await reviewed(app, "o-2", TELEGRAM_REF),
      await reviewed(app, "o-3", undefined),
    ];

    const first = await findChannelPauses(app, { channel: ReviewChannel, limit: 2 });
    const second = await findChannelPauses(app, {
      channel: "review-channel",
      limit: 2,
      cursor: first.nextCursor ?? "",
    });

    expect([...first.items, ...second.items].map((one) => one.pauseId)).toEqual(ids);
    expect(first.items.map((one) => one.externalRef)).toEqual([SLACK_REF, TELEGRAM_REF]);
    expect(second.items[0]).not.toHaveProperty("externalRef");
    expect(second).not.toHaveProperty("nextCursor");
    const pauses = app.resolve(PausedExecutionRepository);
    const spyAll = vi.spyOn(pauses, "findPageOfAllTenants");
    await findChannelPauses(app, { channel: "another-channel" });
    expect(spyAll).toHaveBeenCalledTimes(1);
    spyAll.mockClear();
    await findChannelPauses(app, { channel, pauseId: ids[0] ?? "" });
    expect(spyAll).toHaveBeenCalledTimes(1);
    spyAll.mockRestore();
    const elsewhere = [
      findChannelPauses(app, { channel: "another-channel" }),
      findChannelPauses(app, { channel: ReviewChannel, tenantId: "another-tenant" }),
      findChannelPauses(app, { channel, pauseId: ids[0] ?? "", tenantId: "another-tenant" }),
      findChannelPauses(app, { externalRef: SLACK_REF, channel: "another-channel" }),
      findChannelPauses(app, { pauseId: ids[0] ?? "", channel: "another-channel" }),
    ];
    for (const page of await Promise.all(elsewhere)) expect(page.items).toEqual([]);
  });

  test("a query that names no channel, or two answers to whose, is refused, as is an object that is no application", async ({
    app,
  }) => {
    await app.ready();

    // a JavaScript caller: the type refuses all three
    const unnamed = { pauseId: "p", channel: undefined } as never;
    const blank = { pauseId: "p", channel: "" };
    for (const query of [unnamed, blank]) {
      const asked = findChannelPauses(app, query);
      await expect(asked).rejects.toBeInstanceOf(ValidationError.DtoInvalid);
      await expect(asked).rejects.toMatchObject({
        dto: "ChannelPauseQuery",
        issues: [{ path: "channel", reason: "name the channel the transport listens for" }],
      });
    }
    await expect(
      findChannelPauses(app, { channel, tenantId: "default", allTenants: true }),
    ).rejects.toMatchObject({
      dto: "ChannelPauseQuery",
      issues: [{ path: "allTenants", reason: "give a tenantId or allTenants, not both" }],
    });
    await expect(findChannelPauses({}, { channel, externalRef: SLACK_REF })).rejects.toThrow(
      /not an application instance/,
    );
  });

  test("omits absent channel and expiresAt from a returned pause record", async () => {
    const fakeApp = {};
    const askedAt = new Date("2026-01-05T09:00:00Z");
    attachChannelSeam(fakeApp, () => ({
      hasTenantContext: false,
      goneChannelOf: () => undefined,
      pauses: {
        findPageOfAllTenants: async () => ({
          pauses: [
            {
              pauseId: "p-1",
              tenantId: "default",
              status: PauseStatus.Pending,
              kind: "external-task",
              target: "t",
              askedAt,
            },
          ],
        }),
        findPageByTenantId: async () => ({ pauses: [] }),
      } as never,
    }));
    const page = await findChannelPauses(fakeApp, { channel });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).not.toHaveProperty("channel");
    expect(page.items[0]).not.toHaveProperty("expiresAt");
  });
});

describe("closed pauses of one message in an application of many tenants", () => {
  const test = testWith(ReviewTenantedApplication);

  test("each tenant finds its own only; every tenant's has to be asked for", async ({ app }) => {
    world.externalRef = SLACK_REF;
    const closed = async (tenantId: string): Promise<string> => {
      await execute(
        app,
        ReviewStart,
        { orderId: "o-1" },
        { threadId: "review", tenant: { tenantId } },
      );
      const pauseId = world.sent.at(-1)?.pauseId ?? "";
      const decision = { approved: true };
      await app.resume({ pauseId, decision }, { tenantId, actor: { id: "U1" } });
      return pauseId;
    };
    const [acme, beta] = [await closed("acme"), await closed("beta")];
    const query = { channel: "review-channel", externalRef: SLACK_REF, anyStatus: true } as const;
    const idsOf = async (scope: { tenantId?: string; allTenants?: true }) =>
      (await findChannelPauses(app, { ...query, ...scope })).items.map((one) => one.pauseId);

    expect(await idsOf({ tenantId: "acme" })).toEqual([acme]);
    expect(await idsOf({ tenantId: "beta" })).toEqual([beta]);
    expect(await idsOf({ tenantId: "gamma" })).toEqual([]);
    expect(await idsOf({ allTenants: true })).toEqual([acme, beta]);
    await expect(idsOf({})).rejects.toBeInstanceOf(ValidationError.TenantRequired);
    await expect(idsOf({})).rejects.toMatchObject({
      operation: "findChannelPauses",
      help: "pass { tenantId }, or { allTenants: true } for a listener that serves every tenant: the application declares a tenantContext",
    });
  });
});
