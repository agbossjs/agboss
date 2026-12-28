/**
 * What a channel transport acknowledges an answer by (#1614): every way `app.enqueueResume` refuses it and whether a redelivery
 * may succeed, the start on an instance whose answers nobody continues, and one answer applied once — two fronts, two workers and a
 * crash in between — on the in-memory and the SQLite store.
 */
import { beforeEach, describe, expect, it, test, vi } from "vitest";
import { attachChannels, unansweredWhyOf } from "../../src/application/channel-parts.js";
import { channelSeamOf } from "../../src/app/channel-seam.js";
import { attachChannelInbound, reportChannelInbound } from "../../src/metrics/channel-metrics.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import {
  ANSWER_RETRY_FOR,
  assertTakesChannelAnswers,
  channelRefusalOf,
  ChannelRefusalReason,
} from "../../src/channel-transport.js";
import { invalidDto } from "../../src/dto/errors.js";
import { attachChannelSeam } from "../../src/app/channel-seam.js";
import {
  createApp,
  ConfigError,
  ExecutionError,
  ExecutionRole,
  ExecutionStatus,
  LimitError,
  PauseClosedReason,
  PauseError,
  PauseStatus,
} from "../../src/index.js";
import { WAKE_SPREAD } from "../../src/infrastructure/root-wakes.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours, seconds, type Milliseconds } from "../../src/units/index.js";
import { until } from "../channels/fixtures/pause-scripts.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  resetWorld,
  ReviewMemoryApplication,
  ReviewStart,
  STORES,
  world,
} from "./fixtures/channel-answers.fixture.js";

sqliteFilePerTest();
beforeEach(resetWorld);

const ANN = { actor: { id: "U-ANN" } };
const BOB = { actor: { id: "U-BOB" } };
const APPROVED = { approved: true };
/** An answer given a second ago: its vendor may deliver it again. */
const NOW = new Date("2026-01-05T09:00:00Z");
const ago = (ms: number) => ({ answeredAt: new Date(NOW.getTime() - ms), now: NOW });
const JUST_NOW = ago(1_000);
const THREAD = { threadId: "review-1" };

/** The refusal `call` ends in as a transport reads it; fails the test when it is recorded. */
const refusalOf = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error("the answer was recorded");
    },
    (error: unknown) => channelRefusalOf(error, JUST_NOW),
  );

/** Opens the review on the instance that runs executions; the id its channel was sent. */
async function reviewedOn(app: TestApp, assignees?: readonly string[]): Promise<string> {
  world.assignees = assignees;
  const paused = await execute(app, ReviewStart, { orderId: "o-1" }, THREAD);
  expect(paused.status).toBe(ExecutionStatus.Paused);
  return world.sent[0]?.pauseId ?? "";
}

function instanceOf(apps: readonly TestApp[], index: number): TestApp {
  const app = apps[index];
  if (app === undefined) throw new Error(`no instance ${String(index)}`);
  return app;
}

describe.each(STORES)("an answer refused on the $store store", ({ application }) => {
  const test = testWith(application, { storage: "listed" });

  test("each reason is told apart, and the pause waits on until the one that fits", async ({
    app,
    clock,
  }) => {
    const pauseId = await reviewedOn(app, ["U-ANN"]);
    const click = (decision: unknown, by = ANN) => app.enqueueResume({ pauseId, decision }, by);

    expect(await refusalOf(click(APPROVED, BOB))).toEqual({ reason: "wrong-person" });
    expect(await refusalOf(click({ approved: "maybe" }))).toEqual({ reason: "invalid-value" });
    expect(await refusalOf(app.enqueueResume({ pauseId, reply: "ship it" }, ANN))).toEqual({
      reason: "not-understood",
    });
    expect(
      await refusalOf(app.enqueueResume({ pauseId: "f".repeat(32), decision: APPROVED }, ANN)),
    ).toEqual({ reason: "unknown-pause" });
    await app.pause(THREAD.threadId);
    expect(await refusalOf(click(APPROVED))).toEqual({ reason: "on-hold" });
    await app.unpause(THREAD.threadId);

    await click(APPROVED);

    // the same click delivered again, and somebody else's: the pause has its answer
    expect(await refusalOf(click(APPROVED))).toEqual({
      reason: "closed",
      closedAs: PauseClosedReason.Answered,
    });
    await clock.advance(seconds(31));
    await until(() => world.shipped.length === 1);
  });

  test("a click on a closed pause by a person it was not for: closed and how, never by whom or with what", async ({
    app,
  }) => {
    const pauseId = await reviewedOn(app, ["U-ANN"]);
    await app.enqueueResume({ pauseId, decision: APPROVED }, ANN);

    // the id is the right to ask (#946): who moved a pause learns by the old id that it moved
    for (const by of [ANN, BOB]) {
      const call = app.enqueueResume({ pauseId, decision: APPROVED }, by);
      expect(await refusalOf(call)).toEqual({
        reason: "closed",
        closedAs: PauseClosedReason.Answered,
      });
      await expect(call).rejects.not.toThrow("U-ANN");
    }
  });

  test("a transport that names nobody, or in the wrong field: its fault, never told as the person's", async ({
    app,
  }) => {
    const pauseId = await reviewedOn(app);
    const calls = [{ actor: { id: "" } }, { actor: { id: "  " } }, {}, { ownerId: "U-ANN" }];
    for (const by of calls) {
      const call = app.enqueueResume({ pauseId, decision: APPROVED }, by);
      await expect(call).rejects.toBeInstanceOf(PauseError.PermissionDenied);
      expect(await refusalOf(call)).toEqual({ reason: "not-possible-now", mayPass: true });
    }
  });

  test("a click after the deadline: closed as expired", async ({ app, clock }) => {
    const pauseId = await reviewedOn(app);
    await clock.advance(hours(25));

    expect(await refusalOf(app.enqueueResume({ pauseId, decision: APPROVED }, ANN))).toEqual({
      reason: "closed",
      closedAs: PauseClosedReason.Expired,
    });
  });
});

describe("a refusal that says nothing of the person or the answer", () => {
  test("a build that may not continue the execution: not possible now", () => {
    const versions = { workflowVersion: "1.0.0", configHash: "a" };
    const error = new ExecutionError.IncompatibleResume({
      threadId: "review-1",
      executionId: "e-1",
      paused: versions,
      current: { ...versions, configHash: "b" },
      problems: [],
    });
    expect(channelRefusalOf(error, JUST_NOW)).toEqual({
      reason: "not-possible-now",
      mayPass: true,
    });
  });

  test("an incompatible resume whose answer was already recorded: closed as answered", () => {
    const versions = { workflowVersion: "1.0.0", configHash: "a" };
    const error = new ExecutionError.IncompatibleResume({
      threadId: "review-1",
      executionId: "e-1",
      paused: versions,
      current: { ...versions, configHash: "b" },
      problems: [],
      isAnswerRecorded: true,
    });
    expect(channelRefusalOf(error, JUST_NOW)).toEqual({
      reason: ChannelRefusalReason.Closed,
      closedAs: PauseClosedReason.Answered,
    });
  });
});

/** An API pod, two fronts that take the click, and two workers. */
const SPLIT = [
  { role: ExecutionRole.Api },
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Worker },
  { role: ExecutionRole.Worker },
];

/** Starts all of them, each in its role. */
async function startedAsNamed(apps: readonly TestApp[]): Promise<void> {
  for (const app of apps) await app.ready();
  expect(apps.map((app) => app.role)).toEqual(SPLIT.map(({ role }) => role));
}

describe.each(STORES)(
  "one answer, delivered many times, on the $store store",
  ({ store, application }) => {
    const test = testWith(application, { storage: "listed", instances: SPLIT });

    test("two fronts get it at once: one records it, two workers continue it once", async ({
      apps,
      clock,
    }) => {
      await startedAsNamed(apps);
      const pauseId = await reviewedOn(instanceOf(apps, 0));
      const click = (index: number) =>
        instanceOf(apps, index).enqueueResume({ pauseId, decision: APPROVED }, ANN);

      const deliveries = await Promise.allSettled([click(1), click(2), click(1), click(2)]);

      expect(deliveries.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      for (const delivery of deliveries)
        if (delivery.status === "rejected")
          expect(channelRefusalOf(delivery.reason, JUST_NOW)?.reason).toBe(
            ChannelRefusalReason.Closed,
          );
      // the in-memory store tells the workers, and each draws a wait of its own before it looks; on SQLite the answer waits
      // for their sweep, which is far later
      await clock.advance(WAKE_SPREAD);
      if (store === "in-memory") await until(() => world.shipped.length > 0);
      else expect(world.shipped).toEqual([]);
      await clock.advance(seconds(31));
      await until(() => world.shipped.length > 0);
      await clock.advance(seconds(62));
      expect(world.shipped).toEqual(["o-1"]);
    });

    test("the front dies before the answer is written: not a refusal, the pause waits, the redelivery is recorded", async ({
      apps,
      clock,
    }) => {
      await startedAsNamed(apps);
      const pauseId = await reviewedOn(instanceOf(apps, 0));
      const front = instanceOf(apps, 1);
      vi.spyOn(
        front.resolve(PausedExecutionRepository),
        "resolveByTenantIdAndPauseId",
      ).mockRejectedValueOnce(new Error("connection reset"));
      const click = (app: TestApp) => app.enqueueResume({ pauseId, decision: APPROVED }, ANN);

      expect(await refusalOf(click(front))).toBeUndefined();
      const pauses = front.resolve(PausedExecutionRepository);
      expect(await pauses.findByTenantIdAndPauseId("default", pauseId)).toMatchObject({
        status: PauseStatus.Pending,
      });

      await click(instanceOf(apps, 2));
      await clock.advance(seconds(31));
      await until(() => world.shipped.length === 1);
    });

    test("the front dies after the answer is written: the redelivery learns it is answered, a worker continues it once", async ({
      apps,
      clock,
    }) => {
      await startedAsNamed(apps);
      const pauseId = await reviewedOn(instanceOf(apps, 0));
      const front = instanceOf(apps, 1);
      const store = front.resolve(PausedExecutionRepository);
      const write = store.resolveByTenantIdAndPauseId.bind(store);
      vi.spyOn(store, "resolveByTenantIdAndPauseId").mockImplementationOnce(async (...call) => {
        await write(...call);
        throw new Error("connection reset after the commit");
      });
      const click = (app: TestApp) => app.enqueueResume({ pauseId, decision: APPROVED }, ANN);

      expect(await refusalOf(click(front))).toBeUndefined();
      expect(await refusalOf(click(instanceOf(apps, 2)))).toEqual({
        reason: "closed",
        closedAs: PauseClosedReason.Answered,
      });

      await clock.advance(seconds(31));
      await until(() => world.shipped.length > 0);
      await clock.advance(seconds(62));
      expect(world.shipped).toEqual(["o-1"]);
    });

    test("a reassignment between the check and the write: not recorded for the old assignee", async ({
      apps,
    }) => {
      await startedAsNamed(apps);
      const pauseId = await reviewedOn(instanceOf(apps, 0), ["U-ANN"]);
      const front = instanceOf(apps, 1);
      const store = front.resolve(PausedExecutionRepository);
      const write = store.resolveByTenantIdAndPauseId.bind(store);
      vi.spyOn(store, "resolveByTenantIdAndPauseId").mockImplementationOnce(async (...call) => {
        await instanceOf(apps, 0).reassignPause({ pauseId, assignees: ["U-BOB"] }, ANN);
        return write(...call);
      });
      const click = () => front.enqueueResume({ pauseId, decision: APPROVED }, ANN);

      // changed meanwhile: delivered again, it is asked over the pause as it is now
      expect(await refusalOf(click())).toBeUndefined();
      expect(await refusalOf(click())).toEqual({ reason: "wrong-person" });
      expect(await store.findByTenantIdAndPauseId("default", pauseId)).toMatchObject({
        status: PauseStatus.Pending,
        assignees: ["U-BOB"],
      });
    });
  },
);

describe("what a failure of app.enqueueResume means to a transport", () => {
  it.each([
    [new PauseError.WrongRespondent({}), { reason: "wrong-person" }],
    [new ExecutionError.ThreadOwnerMismatch({}), { reason: "wrong-person" }],
    [new PauseError.PermissionDenied({ message: "no" }), { reason: "wrong-person" }],
    [new PauseError.ChannelInterpreterMissing({}), { reason: "not-understood" }],
    [new PauseError.UninterpretableReply({}), { reason: "not-understood" }],
    [
      new PauseError.UninterpretableReply({ expected: "a plain value: <text>" }),
      { reason: "not-understood", expected: "a plain value: <text>" },
    ],
    [invalidDto({ dto: "D", issues: [] }), { reason: "invalid-value" }],
    [new ExecutionError.Held({}), { reason: "on-hold" }],
    [new ExecutionError.ExternallyPaused({}), { reason: "on-hold" }],
    [new LimitError.Budget({ message: "spent" } as never), { reason: "limit-reached" }],
  ])("%s is final", (error, refusal) => {
    const got = channelRefusalOf(error, JUST_NOW);
    expect(got).toEqual(refusal);
    if (!("expected" in refusal)) expect(got).not.toHaveProperty("expected");
  });

  it.each([
    [new Error("ECONNRESET")],
    [new PauseError.UpdateContended({})],
    ["a text"],
    [undefined],
  ])("%s may succeed later", (error) => {
    expect(channelRefusalOf(error, JUST_NOW)).toBeUndefined();
  });
});

describe("an answer nobody could check", () => {
  const NOT_NOW = { reason: "not-possible-now" };
  const cause = new Error("the directory is down");
  const UNCHECKED = [
    // the hook threw, or the interpreter did: nobody said no
    new PauseError.PermissionDenied({ message: "the hook failed", cause }),
    new PauseError.UninterpretableReply({ message: "not read", cause }),
  ];

  it("is told as not possible now, and may be taken at its redelivery", () => {
    for (const error of UNCHECKED)
      expect(channelRefusalOf(error, JUST_NOW)).toEqual({ ...NOT_NOW, mayPass: true });
  });

  it("a value that does not fit is a verdict, though it has a cause", () => {
    const unfit = invalidDto({ dto: "D", issues: [] });
    expect(
      channelRefusalOf(
        new PauseError.UninterpretableReply({ message: "no", cause: unfit }),
        JUST_NOW,
      ),
    ).toEqual({ reason: "not-understood" });
  });

  it("is delivered again for five minutes after it was given, and then let go: told, and never a 5xx again", () => {
    expect(ANSWER_RETRY_FOR).toBe(300_000);
    for (const error of [...UNCHECKED, new Error("ECONNRESET"), undefined]) {
      expect(channelRefusalOf(error, ago(299_999))?.mayPass ?? true).toBe(true);
      for (const age of [ago(300_000), ago(-300_000), ago(Number.NaN)])
        expect(channelRefusalOf(error, age)).toEqual(NOT_NOW);
    }
  });

  it.each([0, -1, Number.NaN, Infinity])("is not judged with a retryFor of %s", async (time) => {
    const retryFor = time as Milliseconds;
    const down = new Error("ECONNRESET");
    const judged = () => channelRefusalOf(down, { ...ago(0), retryFor });
    expect(judged).toThrow(ConfigError.Option);
    expect(judged).toThrow("[channel.retry-for-invalid]");
    expect(judged).toThrow(expect.objectContaining({ cause: down }));
    // refused for good: its person is told, whatever the listener was given
    const gone = new PauseError.UnknownPause({ message: "no" });
    expect(channelRefusalOf(gone, { ...ago(0), retryFor })).toEqual({ reason: "unknown-pause" });

    // and no listener starts with it
    const app = await createApp(ReviewMemoryApplication, { handleSignals: false });
    const start = (scope: object) => () => {
      assertTakesChannelAnswers(app, { isTenantNamed: true, ...scope });
    };
    try {
      expect(start({ retryFor })).toThrow("[channel.retry-for-invalid]");
      let thrown: unknown;
      try {
        start({ retryFor })();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ConfigError.Option);
      expect(thrown).not.toHaveProperty("cause");
      expect(start({ retryFor: seconds(10) })).not.toThrow();
    } finally {
      await app.close();
    }
  });

  it("is let go sooner by a transport that says so", () => {
    const down = new Error("ECONNRESET");
    expect(channelRefusalOf(down, { ...ago(9_999), retryFor: seconds(10) })).toBeUndefined();
    expect(channelRefusalOf(down, { ...ago(10_000), retryFor: seconds(10) })).toEqual(NOT_NOW);
  });

  it("a refusal for good keeps its reason however old the answer is", () => {
    expect(channelRefusalOf(new PauseError.WrongRespondent({}), ago(900_000))).toEqual({
      reason: "wrong-person",
    });
  });
});

describe("the start of a listener", () => {
  const { All, Api, Ingress, Worker } = ExecutionRole;

  it("answers are continued unless the instance only reads, or its role runs nothing over its own memory", () => {
    const whyOf = (role: ExecutionRole | undefined, isAlone: boolean, continuesNothing = false) =>
      unansweredWhyOf({ role, isAlone, continuesNothing });

    for (const role of [undefined, All, Worker]) expect(whyOf(role, true)).toBeUndefined();
    for (const role of [undefined, All, Worker, Api, Ingress])
      expect(whyOf(role, false)).toBeUndefined();
    for (const role of [Api, Ingress])
      expect(whyOf(role, true)).toBe(
        `the instance has the role "${role}", which continues no execution, and its pauses are in the memory of this process, where no worker finds them: list a storage the workers share, or run it with ExecutionRole.All`,
      );
    expect(whyOf(All, false, true)).toBe(
      "the instance only reads its stores and continues no execution",
    );
  });

  it("the error names the reason and has a type; an application that takes answers passes", () => {
    const refusing = {};
    const taking = {};
    const pauses = {} as never;
    attachChannelSeam(refusing, () => ({
      pauses,
      hasTenantContext: false,
      goneChannelOf: () => undefined,
      unansweredWhy: "it only reads",
    }));
    attachChannelSeam(taking, () => ({
      pauses,
      hasTenantContext: false,
      goneChannelOf: () => undefined,
    }));

    expect(() => {
      assertTakesChannelAnswers(refusing, { isTenantNamed: true });
    }).toThrow(
      new ConfigError.Option({
        message:
          "[channel.answers-not-continued] the channel cannot take answers on this instance: it only reads",
      }),
    );
    expect(() => {
      assertTakesChannelAnswers(taking, { isTenantNamed: true });
    }).not.toThrow();
    expect(() => {
      assertTakesChannelAnswers({}, { isTenantNamed: true });
    }).toThrow(TypeError);
  });

  it("a listener that names no tenant is refused where the application has many, and there only", () => {
    const appOf = (hasTenantContext: boolean): object => {
      const app = {};
      attachChannelSeam(app, () => ({
        pauses: {} as never,
        hasTenantContext,
        goneChannelOf: () => undefined,
      }));
      return app;
    };

    expect(() => {
      assertTakesChannelAnswers(appOf(true), { isTenantNamed: false });
    }).toThrow(
      new ConfigError.Option({
        message:
          "[channel.tenant-not-named] the application declares a tenantContext and the listener names no tenant, so no answer could be recorded: set the listener's tenant, or allTenants: true when it serves every one of them",
      }),
    );
    expect(() => {
      assertTakesChannelAnswers(appOf(true), { isTenantNamed: true });
      assertTakesChannelAnswers(appOf(false), { isTenantNamed: false });
    }).not.toThrow();
  });

  it("an ingress of createApp over the memory of its own process is refused; one that runs executions is not", async () => {
    const options = { handleSignals: false };
    const ingress = await createApp(ReviewMemoryApplication, { ...options, role: Ingress });
    const all = await createApp(ReviewMemoryApplication, options);
    try {
      expect(() => {
        assertTakesChannelAnswers(ingress, { isTenantNamed: true });
      }).toThrow(/^\[channel\.answers-not-continued\].*the role "ingress"/u);
      expect(() => {
        assertTakesChannelAnswers(all, { isTenantNamed: true });
      }).not.toThrow();
    } finally {
      await Promise.all([ingress.close(), all.close()]);
    }
  });

  it("attachChannels marks alone only for an in-memory repo without database or CLI sqlite, and attaches inbound only when given", () => {
    const inMemRepo = new InMemoryPausedExecutionRepository();
    abstract class FakeCustomRepo extends PausedExecutionRepository {}
    const wire = (parts: {
      database?: unknown;
      cliSqlitePath?: string;
      repo?: unknown;
      registersBuild?: boolean;
      isolatedChild?: unknown;
      onInbound?: (event: unknown) => void;
    }) => {
      const app = {};
      attachChannels(
        {
          app,
          infrastructure: { pausedExecutions: inMemRepo } as never,
        },
        {
          hasTenantContext: false,
          providers: parts.repo === undefined ? [] : [parts.repo],
        } as never,
        {
          role: Api,
          seams: {
            database: parts.database,
            cliSqlitePath: parts.cliSqlitePath,
            registersBuild: parts.registersBuild,
            isolatedChild: parts.isolatedChild,
          } as never,
          workflows: [],
          onInbound: parts.onInbound,
        },
      );
      return app;
    };

    expect(channelSeamOf(wire({})).unansweredWhy).toContain('the role "api"');
    expect(channelSeamOf(wire({ database: {} })).unansweredWhy).toBeUndefined();
    expect(channelSeamOf(wire({ cliSqlitePath: "/tmp/x.db" })).unansweredWhy).toBeUndefined();
    expect(channelSeamOf(wire({ repo: FakeCustomRepo })).unansweredWhy).toBeUndefined();
    expect(channelSeamOf(wire({ registersBuild: false })).unansweredWhy).toContain("only reads");
    expect(channelSeamOf(wire({ isolatedChild: {} })).unansweredWhy).toContain("only reads");

    const onInbound = vi.fn();
    const withMeter = wire({ onInbound });
    reportChannelInbound(withMeter, {
      channel: "c",
      transport: "webhook",
      outcome: "accepted",
      durationSeconds: 0.1,
    });
    expect(onInbound).toHaveBeenCalledTimes(1);

    const withoutMeter = wire({});
    expect(() => {
      reportChannelInbound(withoutMeter, {
        channel: "c",
        transport: "webhook",
        outcome: "accepted",
        durationSeconds: 0.1,
      });
    }).not.toThrow();

    // attachChannels with onInbound undefined leaves an already-attached recorder intact
    const existing = vi.fn();
    const preAttached = {};
    attachChannelInbound(preAttached, existing);
    attachChannels(
      {
        app: preAttached,
        infrastructure: { pausedExecutions: inMemRepo } as never,
      },
      { hasTenantContext: false, providers: [] } as never,
      {
        role: Api,
        seams: {},
        workflows: [],
        onInbound: undefined,
      },
    );
    reportChannelInbound(preAttached, {
      channel: "c",
      transport: "webhook",
      outcome: "accepted",
      durationSeconds: 0.1,
    });
    expect(existing).toHaveBeenCalledTimes(1);
  });
});
