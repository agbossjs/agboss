/**
 * #1520: an answer that reaches a build which does not have the pause's channel — it was renamed, or a rolling deployment serves
 * the click with the other build. What that channel verifies is unknown there, so the answer is refused and the pause stays
 * open: a channel not found is never read as one that verifies nothing.
 */
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { PauseActor } from "../../src/channels/pause-contexts.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { channelRefusalOf, findChannelPauses } from "../../src/channel-transport.js";
import { ExecutionStatus, Logger } from "../../src/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { hours } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  resetWorld,
  ReviewChannel,
  ReviewSqliteApplication,
  ReviewStart,
  world,
} from "./fixtures/channel-answers.fixture.js";
import {
  ChatChannel,
  desk,
  DeskSqliteApplication,
  DeskStart,
  RenamedChannel,
  RenamedChannelApplication,
  resetDesk,
} from "./fixtures/other-builds.fixture.js";

sqliteFilePerTest();
beforeEach(() => {
  resetWorld();
  resetDesk();
});

type App = Awaited<ReturnType<typeof createTestAppWith>>;
const APPROVED = { approved: true };
const ANN = { id: "U-ANN" };
/** What a channel tells the person, and that the vendor's redelivery may be taken. */
const NOT_NOW = { reason: "not-possible-now", mayPass: true };

/** The answer was given now: its vendor may deliver it again. */
const JUST_NOW = { answeredAt: new Date(0), now: new Date(0) };

/** Both builds on one database, each closed after `run`. */
async function onBothBuilds(run: (asking: App, other: App) => Promise<void>): Promise<void> {
  const asking = await createTestAppWith(ReviewSqliteApplication);
  const other = await createTestAppWith(RenamedChannelApplication);
  try {
    await run(asking, other);
  } finally {
    await other.close();
    await asking.close();
  }
}

async function askedOn(app: App, assignees?: readonly string[]): Promise<string> {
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

/** Every way a person moves a pause towards an approval. */
const acts = (app: App, pauseId: string, actor?: PauseActor) => {
  const by = actor === undefined ? {} : { actor };
  return [
    () => app.resume({ pauseId, decision: APPROVED }, by),
    () => app.enqueueResume({ pauseId, decision: APPROVED }, by),
    () => app.enqueueResume({ pauseId, reply: "yes" }, by),
    () => app.reassignPause({ pauseId, assignees: ["U-EVE"] }, by),
    () => app.setPauseTimeout({ pauseId, timeout: hours(1) }, by),
  ];
};

describe("a build without the pause's channel", () => {
  test.for([
    ["for nobody in particular", undefined, { id: "U-EVE", orgId: "T2" }],
    [
      "for nobody in particular, by its own organisation's",
      undefined,
      { id: "U-ANN", orgId: "T1" },
    ],
    ["for the one who acts", ["U-ANN"], ANN],
  ] as const)(
    "refuses every act on a pause %s, says why, and leaves it to the build that has it",
    async ([, assignees, actor]) => {
      await onBothBuilds(async (asking, other) => {
        const pauseId = await askedOn(asking, assignees);
        world.verifies = { orgId: "T1" };

        for (const act of acts(other, pauseId, actor)) {
          const refused = await errorOf(act());
          expect(refused).toBeInstanceOf(PauseError.PermissionDenied);
          expect((refused as Error).message).toMatch(
            /channel review-channel is not in this build.*renamed.*reassign/,
          );
          expect(channelRefusalOf(refused, JUST_NOW)).toEqual(NOT_NOW);
        }
        expect((await other.listPauses({ allTenants: true })).items).toHaveLength(1);
        expect(world.shipped).toEqual([]);

        await asking.resume(
          { pauseId, decision: APPROVED },
          { actor: { id: "U-ANN", orgId: "T1" } },
        );
        expect(world.shipped).toEqual(["o-1"]);
      });
    },
  );

  test("refuses an answer that names nobody too", async () => {
    await onBothBuilds(async (asking, other) => {
      const pauseId = await askedOn(asking);
      const refused = await errorOf(other.resume({ pauseId, decision: APPROVED }));
      expect(refused).toBeInstanceOf(PauseError.PermissionDenied);
    });
  });

  test("an operator who says so moves the pause to the channel it has, where it is answered", async () => {
    await onBothBuilds(async (asking, other) => {
      const pauseId = await askedOn(asking, ["U-ANN"]);

      await other.reassignPause(
        { pauseId, channel: RenamedChannel, assignees: ["U-ANN"] },
        { actor: { id: "operator" }, anyAssignee: true },
      );

      const moved = world.sent.at(-1)?.pauseId ?? "";
      expect(moved).not.toBe(pauseId);
      await other.resume({ pauseId: moved, decision: APPROVED }, { actor: ANN });
      expect(world.shipped).toEqual(["o-1"]);
    });
  });
});

describe("a listener that looks its pause up by the channel's new name", () => {
  const CARD = "C1:42";
  const FORMER = "review-channel";
  const query = { channel: RenamedChannel, allTenants: true } as const;

  test("is refused by the pause's id and by its message: the person is told, the log names both channels", async () => {
    await onBothBuilds(async (asking, other) => {
      world.externalRef = CARD;
      const pauseId = await askedOn(asking);
      const warned = vi.spyOn(other.resolve(Logger), "write");

      for (const by of [{ pauseId }, { externalRef: CARD }]) {
        const refused = await errorOf(findChannelPauses(other, { ...query, ...by }));
        expect(refused).toBeInstanceOf(PauseError.PermissionDenied);
        expect((refused as Error).message).toContain(`channel ${FORMER} is not in this build`);
        expect((refused as Error).message).not.toContain(pauseId);
        expect(channelRefusalOf(refused, JUST_NOW)).toEqual(NOT_NOW);
      }
      // a string channel name is reported as given too
      const byName = await errorOf(
        findChannelPauses(other, { channel: "review-desk-channel", allTenants: true, pauseId }),
      );
      expect(byName).toBeInstanceOf(PauseError.PermissionDenied);
      // another pause's id or ref never hits the gone-channel pause
      expect((await findChannelPauses(other, { ...query, externalRef: "OTHER:99" })).items).toEqual(
        [],
      );
      expect((await findChannelPauses(other, { ...query, pauseId: "f".repeat(32) })).items).toEqual(
        [],
      );

      const entries = warned.mock.calls.map(([entry]) => entry);
      expect(entries.map(({ code }) => code)).toEqual([
        "pause.channel-not-found",
        "pause.channel-not-found",
        "pause.channel-not-found",
      ]);
      expect(entries[0]?.message).toMatch(
        /listener of channel review-desk-channel.*channel review-channel/,
      );
      expect(entries[2]?.message).toMatch(
        /listener of channel review-desk-channel.*channel review-channel/,
      );
      expect(JSON.stringify(entries)).not.toContain(pauseId);
      expect((await findChannelPauses(asking, { channel: FORMER, pauseId })).items).toHaveLength(1);
    });
  });

  test("a click on a card that is closed, on nothing, or in another tenant finds nothing, as before", async () => {
    await onBothBuilds(async (asking, other) => {
      const pauseId = await askedOn(asking);
      await asking.resume({ pauseId, decision: APPROVED }, { actor: ANN });
      for (const by of [{ pauseId }, { pauseId: "f".repeat(32) }, { externalRef: CARD }, {}])
        expect((await findChannelPauses(other, { ...query, ...by })).items).toEqual([]);
    });
  });
});

describe("a pause of another application on the same store", () => {
  const review = {
    application: ReviewSqliteApplication,
    channel: ReviewChannel,
    ask: async (app: App) => {
      await execute(app, ReviewStart, { orderId: "o-1" }, { threadId: "review-1" });
      return world.sent.at(-1)?.pauseId ?? "";
    },
  };
  const chat = {
    application: DeskSqliteApplication,
    channel: ChatChannel,
    ask: async (app: App) => {
      await execute(app, DeskStart, { orderId: "o-1" }, { threadId: "desk-1" });
      return desk.sent.at(-1)?.pauseId ?? "";
    },
  };

  test.for([
    ["the review's listener, the desk's pause", review, chat, false],
    ["the desk's listener, the review's pause", chat, review, false],
    ["the review's listener, started after the desk", review, chat, true],
    ["the desk's listener, started after the review", chat, review, true],
  ] as const)(
    "is not this one's to refuse: %s — nothing is found and nothing is logged",
    async ([, listens, asks, isLate]) => {
      const first = await createTestAppWith((isLate ? asks : listens).application);
      const second = await createTestAppWith((isLate ? listens : asks).application);
      const [listening, asking] = isLate ? [second, first] : [first, second];
      try {
        const pauseId = await asks.ask(asking);
        const written = vi.spyOn(listening.resolve(Logger), "write");

        const query = { channel: listens.channel, pauseId, allTenants: true } as const;
        expect((await findChannelPauses(listening, query)).items).toEqual([]);

        expect(written.mock.calls.map(([{ code }]) => code)).not.toContain(
          "pause.channel-not-found",
        );
        const own = { channel: asks.channel, pauseId, allTenants: true } as const;
        expect((await findChannelPauses(asking, own)).items).toHaveLength(1);
      } finally {
        await second.close();
        await first.close();
      }
    },
  );
});

describe("a pause opened before the upgrade", () => {
  test("by a channel that still verifies nothing: its person answers, nobody else", async () => {
    await onBothBuilds(async (asking) => {
      const pauseId = await askedOn(asking, ["U-ANN"]);
      const eve = errorOf(
        asking.resume({ pauseId, decision: APPROVED }, { actor: { id: "U-EVE" } }),
      );
      expect(await eve).toBeInstanceOf(PauseError.PermissionDenied);
      expect(channelRefusalOf(await eve, JUST_NOW)).toEqual({ reason: "wrong-person" });
      await asking.resume({ pauseId, decision: APPROVED }, { actor: ANN });
      expect(world.shipped).toEqual(["o-1"]);
    });
  });

  test("by a channel that serves one workspace since: an actor of none, or no actor, is refused", async () => {
    await onBothBuilds(async (asking) => {
      const pauseId = await askedOn(asking);
      world.verifies = { orgId: "T1" };
      for (const act of [...acts(asking, pauseId, ANN), ...acts(asking, pauseId)])
        expect(await errorOf(act())).toBeInstanceOf(PauseError.PermissionDenied);
      await asking.resume({ pauseId, decision: APPROVED }, { actor: { ...ANN, orgId: "T1" } });
      expect(world.shipped).toEqual(["o-1"]);
    });
  });

  test("for a workspace its channel verifies no longer: whoever names it is refused, and told why", async () => {
    await onBothBuilds(async (asking) => {
      world.verifies = { orgs: true };
      world.assignees = [{ id: "U-ANN", orgId: "T1" }];
      await execute(asking, ReviewStart, { orderId: "o-1" }, { threadId: "review-1" });
      const pauseId = world.sent.at(-1)?.pauseId ?? "";
      world.verifies = {};

      for (const act of acts(asking, pauseId, { ...ANN, orgId: "T1" })) {
        const refused = await errorOf(act());
        expect(refused).toBeInstanceOf(PauseError.PermissionDenied);
        expect((refused as Error).message).toMatch(/channel review-channel does not verify/);
        // nobody can say it is not them: a build whose channel verifies it takes the same answer
        expect(channelRefusalOf(refused, JUST_NOW)).toEqual(NOT_NOW);
      }
    });
  });
});
