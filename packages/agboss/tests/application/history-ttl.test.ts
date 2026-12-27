/**
 * #1318 — `@Workflow({ historyTtl })` with a duration is applied: a workflow's kept executions go after the shorter
 * of it and `@Application({ retention: { executionRecords } })`, a value shortened later reaches the rows already there
 * at the next look of the sweep, and the thread's `@Memory({ ttl })` is not shortened. An application that needs a
 * cutoff per workflow does not assemble on a store that does not declare it, and a duration that can do nothing because
 * no history is kept at all is a warning.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { historyNotKeptWarnings, previewRetentionOf } from "../../src/application/history-ttl.js";
import { assemblyWarningsOf } from "../../src/application/start-log.js";
import type { Class } from "../../src/components/injection.js";
import { ExecutionHistoryRepository, Ttl, type AnyTenantApp } from "../../src/index.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { TEST_START } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import { days, hours, minutes } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  forever,
  foreverParent,
  historyApplicationOf,
  HistoryTtlApplication,
  longer,
  noteWorkflowOf,
  OneCutoffHistoryRepository,
  remembered,
  short,
  shortParent,
  SqliteHistoryTtlApplication,
} from "./fixtures/history-ttl.fixture.js";

sqliteFilePerTest();

type Resolving = Pick<AnyTenantApp, "resolve">;

const isKept = async (app: Resolving, executionId: string): Promise<boolean> =>
  (await app.resolve(ExecutionHistoryRepository).findAllByExecutionId(executionId)).length > 0;

const applications = [
  ["in memory", testWith(HistoryTtlApplication)],
  ["on SQLite", testWith(SqliteHistoryTtlApplication, { storage: "listed" })],
] as const;

describe.each(applications)("#1318: a workflow's historyTtl (%s)", (_name, test) => {
  test("a duration shorter than the application's retention removes the workflow's records first", async ({
    app,
    clock,
  }) => {
    const [first, second, third] = [
      await execute(app, short.Start, { text: "one hour" }),
      await execute(app, forever.Start, { text: "the application's day" }),
      await execute(app, longer.Start, { text: "90 days, bounded by the application's day" }),
    ];

    await clock.advance(minutes(55));
    expect(await isKept(app, first.executionId)).toBe(true);
    await clock.advance(minutes(10));

    expect(await isKept(app, first.executionId)).toBe(false);
    expect(await isKept(app, second.executionId)).toBe(true);
    expect(await isKept(app, third.executionId)).toBe(true);

    // Ttl.Forever and a longer duration are no limit of their own: the application's still applies
    await clock.advance(hours(23));
    expect(await isKept(app, second.executionId)).toBe(false);
    expect(await isKept(app, third.executionId)).toBe(false);
  });

  test("a child's records go with its root's record, by the root's workflow", async ({
    app,
    clock,
  }) => {
    const bounded = await execute(app, shortParent.Start, { text: "a forever child" });
    const unbounded = await execute(app, foreverParent.Start, { text: "an hour's child" });

    await clock.advance(minutes(90));
    // the child's workflow keeps an hour, its root's the application's day
    const [kept] = await app
      .resolve(ExecutionHistoryRepository)
      .findAllByExecutionId(unbounded.executionId);
    expect(kept?.children.map((child) => child.workflow.name)).toEqual(["short-history-workflow"]);
    expect(await isKept(app, bounded.executionId)).toBe(true);

    await clock.advance(hours(1));
    expect(await isKept(app, bounded.executionId)).toBe(false);
    expect(await isKept(app, unbounded.executionId)).toBe(true);
  });

  test("a value shortened later, Ttl.None included, reaches the rows already there at the next look", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const history = app.resolve(ExecutionHistoryRepository);
    // rows an earlier version of the application left: they ended two hours ago, kept under a longer ttl
    const endedAt = new Date(Date.parse(TEST_START) - hours(2)).toISOString();
    const earlier = (executionId: string, name: string) =>
      recordOf(executionId, {
        startedAt: endedAt,
        endedAt,
        workflow: { name, version: "0.9.0", startedVersion: "0.9.0", configHash: "c0ffee" },
      });
    await history.save(earlier("was-longer", "short-history-workflow"));
    await history.save(earlier("was-kept", "no-history-workflow"));
    await history.save(earlier("is-forever", "forever-history-workflow"));

    await clock.advance(minutes(2));

    expect(await isKept(app, "was-longer")).toBe(false);
    expect(await isKept(app, "was-kept")).toBe(false);
    expect(await isKept(app, "is-forever")).toBe(true);
  });

  test("the thread's memory keeps its own ttl: the history goes, the turn stays", async ({
    app,
    clock,
  }) => {
    const run = await execute(app, remembered.Start, { text: "remember me" });

    await clock.advance(hours(2));

    expect(await isKept(app, run.executionId)).toBe(false);
    expect(
      await app
        .resolve(ExecutionRecordRepository)
        .findByTenantIdAndRunId("default", run.executionId),
    ).toBeDefined();
  });
});

const KEPT = { retention: { executionRecords: hours(24) } };

/** The violations assembly refuses the application with. */
async function refusalOf(
  application: Class,
): Promise<{ code: string; message: string; nodes?: readonly string[] }[]> {
  try {
    await applicationOf(application);
  } catch (error) {
    const { violations } = error as {
      violations?: readonly { code: string; message: string; nodes?: readonly string[] }[];
    };
    if (violations === undefined) throw error;
    return violations.map(({ code, message, nodes }) => ({ code, message, nodes }));
  }
  return [];
}

describe("#1318: [store.history-ttl-unsupported]", () => {
  const providers = [OneCutoffHistoryRepository];

  it("a store that does not declare sweepsByWorkflow is refused, with every workflow that needs it", async () => {
    const none = noteWorkflowOf("refused-none", Ttl.None);

    expect(
      await refusalOf(
        historyApplicationOf([short.Flow, forever.Flow, none.Flow], { providers, ...KEPT }),
      ),
    ).toEqual([
      {
        code: "store.history-ttl-unsupported",
        message:
          "OneCutoffHistoryRepository does not declare that it removes a workflow's records at a cutoff of its own, and it is asked to for short-history-workflow, refused-none-workflow (a historyTtl shorter than retention.executionRecords): those records would stay for the application's retention — read the second argument of deleteExpired(cutoff, cutoffsByWorkflow) and declare static store = { backend, sweepsByWorkflow: true } (executionHistoryContract checks both), or set historyTtl: Ttl.Forever",
        nodes: ["history-ttl-1-application"],
      },
    ]);
  });

  it("the same store is fine when no workflow needs a cutoff of its own, and when no history is kept", async () => {
    expect(
      await refusalOf(historyApplicationOf([forever.Flow, longer.Flow], { providers, ...KEPT })),
    ).toEqual([]);
    const asLong = noteWorkflowOf("as-long", hours(24));
    expect(await refusalOf(historyApplicationOf([asLong.Flow], { providers, ...KEPT }))).toEqual(
      [],
    );
    expect(await refusalOf(historyApplicationOf([short.Flow], { providers }))).toEqual([]);
  });

  it("a store of the project that extends the built-in one inherits its declaration", async () => {
    expect(await refusalOf(historyApplicationOf([short.Flow], KEPT))).toEqual([]);
    expect(await refusalOf(SqliteHistoryTtlApplication)).toEqual([]);
  });
});

describe("#1318: [retention.history-not-kept]", () => {
  const warningsOf = async (application: Class) =>
    assemblyWarningsOf(await applicationOf(application));

  it("a duration while retention.executionRecords is not set: nothing is kept, so it does nothing", async () => {
    const week = noteWorkflowOf("week", days(7));

    expect(
      (await warningsOf(historyApplicationOf([week.Flow, forever.Flow]))).filter(
        ({ code }) => code === "retention.history-not-kept",
      ),
    ).toEqual([
      {
        code: "retention.history-not-kept",
        message:
          "week-workflow sets a historyTtl duration, and its application sets no retention.executionRecords: no history is kept at all, so the duration does nothing — set @Application({ retention: { executionRecords: days(30) } }), or historyTtl: Ttl.None",
      },
    ]);
  });

  it("Ttl.Forever and Ttl.None say nothing, nor does a duration where a history is kept", async () => {
    const none = noteWorkflowOf("silent-none", Ttl.None);

    expect(
      (await warningsOf(historyApplicationOf([forever.Flow, none.Flow]))).filter(
        ({ code }) => code === "retention.history-not-kept",
      ),
    ).toEqual([]);
    expect(
      (await warningsOf(historyApplicationOf([short.Flow], KEPT))).filter(
        ({ code }) => code === "retention.history-not-kept",
      ),
    ).toEqual([]);
    expect(
      historyNotKeptWarnings({
        workflows: [],
        componentOptions: { historyTtlOf: () => undefined } as never,
        executionRecordRetention: hours(24),
      }),
    ).toEqual([]);
  });
});

describe("#1318: previewRetentionOf", () => {
  it("returns the shorter of historyTtl and executionRecords, omits Ttl.None, and returns empty when retention is unset", async () => {
    const assembled = await applicationOf(HistoryTtlApplication);
    const sources = {
      workflows: assembled.workflows,
      componentOptions: assembled.componentOptions,
      executionRecordRetention: hours(24),
    };

    const preview = previewRetentionOf(sources);
    expect(preview.get("short-history-workflow")).toBe(hours(1));
    expect(preview.get("longer-history-workflow")).toBe(hours(24));
    expect(preview.get("forever-history-workflow")).toBe(hours(24));
    expect(preview.has("no-history-workflow")).toBe(false);

    expect(previewRetentionOf({ ...sources, executionRecordRetention: undefined })).toEqual(
      new Map(),
    );
  });
});
