/**
 * #1520 AC1 — `ChannelOutcome.decided(value, { actor })` and `.replied(text, { actor })` from a channel's `poll()`: the
 * actor is checked (a key's text, the pause's respondent, the target's `permitAnswer`) before anything is written; an
 * authorized one is kept only in the actor-indexed pause and history rows — never in the audit log, a checkpoint (an
 * approval's `by` is "an approver") or a prompt — and erased with them; a refused one leaves the pause pending. The races:
 * two instances polling, a poll against the actor's erasure, a poll against the pause's deadline.
 */
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeEach, describe, expect } from "vitest";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { PausedExecutionRepository, PauseResolution, PauseStatus } from "../../src/index.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { span } from "../flow/fixtures/pause-extension.fixture.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  PollActorApplication,
  PolledClerkAgent,
  PolledRefundTool,
  PolledStart,
  resetVendor,
  vendor,
} from "./poll-actor.fixture.js";

const file = sqliteFilePerTest();
// the key an actor is anonymised under (#1471): the storage names it, the test sets it
process.env.AGBOSS_SQLITE_TEST_ANONYMISATION = "poll-actor-anonymisation-secret-0123456789";
afterAll(() => {
  delete process.env.AGBOSS_SQLITE_TEST_ANONYMISATION;
});
const one = testWith(PollActorApplication, { storage: "listed" });
const two = testWith(PollActorApplication, { storage: "listed", instances: 2 });

const OCTOCAT = { id: "github:octocat", orgId: "github-org:agbossjs" };
/** The rows an actor may be named in (#1471 decision 118): the pause and history stores and their index. */
const ACTOR_TABLES = new Set([
  "pauses",
  "paused_executions",
  "pause_notices",
  "pause_answers",
  "execution_history",
  "agboss_actor_index",
]);

beforeEach(resetVendor);

/** Every `table.column` of the test's file whose text holds `text`, read from the file itself, never through a store. */
function rawHits(text: string): string[] {
  const database = new DatabaseSync(file.path, { readOnly: true });
  try {
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name));
    const hits = new Set<string>();
    for (const table of tables)
      for (const row of database.prepare(`SELECT * FROM "${table}"`).all())
        for (const [column, value] of Object.entries(row)) {
          const cell =
            value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : String(value);
          if (cell.includes(text)) hits.add(`${table}.${column}`);
        }
    return [...hits].sort();
  } finally {
    database.close();
  }
}

const tablesOf = (hits: readonly string[]): string[] => [
  ...new Set(hits.map((hit) => hit.split(".")[0] ?? "")),
];

/** The refund asked of the clerk; `isAnswered`: the clerk's reply after its tool, scripted only when the tool runs. */
async function refundAsked(
  app: TestApp,
  mockModel: (agent: typeof PolledClerkAgent) => { thenReturn: (...steps: unknown[]) => unknown },
  isAnswered = true,
): Promise<void> {
  const steps = [callTool(PolledRefundTool, { orderId: "A-1" })];
  mockModel(PolledClerkAgent).thenReturn(...steps, ...(isAnswered ? [replyWith("Refunded.")] : []));
  await app.ready();
  await execute(app, PolledStart, { text: "refund A-1" }, { threadId: "refund-1" });
}

const pauseOf = async (app: TestApp): Promise<PauseRecord> => {
  const found = await app
    .resolve(PausedExecutionRepository)
    .findByTenantIdAndPauseId("default", vendor.sent[0]?.pauseId ?? "");
  if (found === undefined) throw new Error("the pause is stored");
  return found;
};

/** Lets the first poll run: its interval, the claim and the outcome's write. */
async function polled(clock: VirtualClock, count = 1): Promise<void> {
  await clock.advance(span(minutes(2), seconds(10)));
  await until(() => vendor.asked.length >= count, "the channel's poll");
  await clock.advance(seconds(1));
}

describe("#1520 AC1: a poll that names who answered", () => {
  one(
    "verifies permitAnswer, indexes actor_ids & scrubs on erase: the authorized actor's answer runs the tool once, kept in the pause and history rows only",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never);
      vendor.script = [() => ChannelOutcome.decided({ approved: true }, { actor: OCTOCAT })];

      await polled(clock);
      await until(() => vendor.refunded.length === 1, "the refund");
      await clock.advance(seconds(1));

      expect(vendor.permitted).toStrictEqual([OCTOCAT]);
      const stored = await pauseOf(app);
      expect(stored.resolution).toBe(PauseResolution.DecidedOnPoll);
      expect(stored.answer?.actor).toStrictEqual(OCTOCAT);
      // the tree's end keeps its history (historyTtl): the record's pauses[] name who answered
      await until(
        () => rawHits("refund-1").some((hit) => hit.startsWith("execution_history.")),
        "the execution's history",
      );
      const hits = rawHits(OCTOCAT.id);
      expect(tablesOf(hits).sort()).toEqual([
        "agboss_actor_index",
        "execution_history",
        "pause_answers",
        "pauses",
      ]);
      expect(tablesOf(hits).filter((table) => !ACTOR_TABLES.has(table))).toStrictEqual([]);

      const report = await app.eraseData({ actorId: OCTOCAT.id });

      expect(report.status).toBe(EraseStatus.Completed);
      expect(rawHits(OCTOCAT.id)).toStrictEqual([]);
      expect((await pauseOf(app)).answer?.actor?.id).toBe(report.selector.actorPseudonym);
      expect(vendor.refunded).toStrictEqual(["A-1"]);
    },
  );

  one(
    "an actor permitAnswer refuses leaves the pause pending: nothing recorded, the tool never runs, polled again",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never, false);
      vendor.script = [
        () => ChannelOutcome.decided({ approved: true }, { actor: { id: "github:mallory" } }),
        () => ChannelOutcome.awaitReply(),
      ];

      await polled(clock);

      expect(vendor.permitted).toStrictEqual([{ id: "github:mallory" }]);
      const stored = await pauseOf(app);
      expect(stored.status).toBe(PauseStatus.Pending);
      expect(stored.answer).toBeUndefined();
      expect(stored.pollClaimToken).toBeUndefined();
      expect(stored.nextPollAt).toEqual(
        new Date((stored.lastPolledAt?.getTime() ?? 0) + minutes(2)),
      );
      expect(rawHits("github:mallory")).toStrictEqual([]);
      await polled(clock, 2);
      expect(vendor.refunded).toStrictEqual([]);
    },
  );

  one(
    "an actor whose id is no key's text is refused before anything reads or writes it: permitAnswer is not asked, no row holds it",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never, false);
      vendor.script = [
        () => ChannelOutcome.decided({ approved: true }, { actor: { id: "github:octo​cat" } }),
      ];

      await polled(clock);

      expect(vendor.permitted).toStrictEqual([]);
      expect((await pauseOf(app)).status).toBe(PauseStatus.Pending);
      expect(rawHits("octo​cat")).toStrictEqual([]);
      expect(vendor.refunded).toStrictEqual([]);
    },
  );

  one(
    "no actor (a CI run): no permit asked, the channel decided — its name the approval's decider",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never);
      vendor.script = [() => ChannelOutcome.decided({ approved: true })];

      await polled(clock);
      await until(() => vendor.refunded.length === 1, "the refund");

      expect(vendor.permitted).toStrictEqual([]);
      expect((await pauseOf(app)).answer?.actor).toBeUndefined();
    },
  );

  one(
    "a person's free-text reply is read by the interpreter and answers as that person; an unreadable one leaves the pause pending",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never);
      vendor.script = [
        () => ChannelOutcome.replied("maybe later", { actor: OCTOCAT }),
        () => ChannelOutcome.replied("approve", { actor: OCTOCAT }),
      ];

      await polled(clock);
      expect((await pauseOf(app)).status).toBe(PauseStatus.Pending);
      expect(vendor.refunded).toStrictEqual([]);

      await polled(clock, 2);
      await until(() => vendor.refunded.length === 1, "the refund");

      expect(vendor.permitted).toStrictEqual([OCTOCAT]);
      expect((await pauseOf(app)).answer).toMatchObject({
        decision: { approved: true },
        actor: OCTOCAT,
      });
    },
  );
});

describe("#1520 AC1: the races of a polled actor", () => {
  two(
    "two instances polling one pause record one answer, as one actor, and run the tool once",
    async ({ apps, clock, mockModel }) => {
      const [first] = apps;
      if (first === undefined) throw new Error("no instance");
      for (const app of apps) await app.ready();
      await refundAsked(first, mockModel as never);
      vendor.script = [() => ChannelOutcome.decided({ approved: true }, { actor: OCTOCAT })];

      await polled(clock);
      await until(() => vendor.refunded.length === 1, "the refund");
      await clock.advance(minutes(10));

      expect(vendor.refunded).toStrictEqual(["A-1"]);
      expect(vendor.asked).toHaveLength(1);
      expect((await pauseOf(first)).answer?.actor).toStrictEqual(OCTOCAT);
    },
  );

  one(
    "the actor erased while its poll was in flight: the answer written after is the pseudonym, never the raw id",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vendor.script = [
        () => gate.then(() => ChannelOutcome.decided({ approved: true }, { actor: OCTOCAT })),
      ];
      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => vendor.asked.length === 1, "the channel's poll");

      const report = await app.eraseData({ actorId: OCTOCAT.id });
      release();
      await until(() => vendor.refunded.length === 1, "the refund");
      await clock.advance(seconds(1));

      expect(report.status).toBe(EraseStatus.Completed);
      expect((await pauseOf(app)).answer?.actor?.id).toBe(report.selector.actorPseudonym);
      expect(rawHits(OCTOCAT.id)).toStrictEqual([]);
    },
  );

  one(
    "the pause's deadline passing while its poll was in flight: the late answer is refused, the expiry owns the pause, nothing runs",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never, false);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vendor.script = [
        () => gate.then(() => ChannelOutcome.decided({ approved: true }, { actor: OCTOCAT })),
      ];
      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => vendor.asked.length === 1, "the channel's poll");

      // the deadline moves to five seconds from now, inside the poll's own timeout: the expiry owns the pause first
      const pauseId = vendor.sent[0]?.pauseId ?? "";
      await app.setPauseTimeout({ pauseId, timeout: seconds(5) }, { actor: { id: "operator-1" } });
      await clock.advance(seconds(6));
      release();
      await clock.advance(seconds(6));

      const stored = await pauseOf(app);
      expect(stored.resolution).not.toBe(PauseResolution.DecidedOnPoll);
      expect(stored.answer?.actor).toBeUndefined();
      expect(vendor.refunded).toStrictEqual([]);
      expect(rawHits(OCTOCAT.id)).toStrictEqual([]);
    },
  );
});
