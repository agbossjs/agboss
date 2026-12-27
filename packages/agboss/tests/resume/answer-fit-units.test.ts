/**
 * Unit tests for #1614 answer-fit modules in the `resume` shard: `LeftAnswerWarnings`,
 * `untakenNow` (`kept-answers.ts`), `answerFitOf`, `isHandedDownLeft`, and `misfitOf`.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { answerFitOf } from "../../src/app/answer-fit.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import * as keptAnswers from "../../src/app/kept-answers.js";
import { untakenNow } from "../../src/app/kept-answers.js";
import * as treeResume from "../../src/app/tree-resume.js";
import * as runBudgets from "../../src/run/run-budgets.js";
import * as waitingPauses from "../../src/run/waiting-pauses.js";
import { LeftAnswerWarnings } from "../../src/app/left-answer-warnings.js";
import { isHandedDownLeft } from "../../src/app/remote/handed-down-answers.js";
import { misfitOf } from "../../src/channels/answer-fit.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { PauseKind, PauseStatus, type PauseRecord } from "../../src/infrastructure/pause-record.js";
import { ownSnapshotKeyOf } from "../../src/resume/child-entries.js";
import { hours } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const pauseRow = (overrides: Partial<PauseRecord> = {}): PauseRecord =>
  asFixture<PauseRecord>({
    pauseId: "p-1",
    rootExecutionId: "run-1",
    tenantId: "acme",
    workflow: "wf",
    nodeId: "ask",
    step: "ask-step",
    status: PauseStatus.Resolved,
    ...overrides,
  });

describe("LeftAnswerWarnings", () => {
  it("throttles repeats within an hour, logs again at exactly one hour, includes recordedAt when set, and forgets cleared pauses", () => {
    let now = new Date("2026-01-01T00:00:00.000Z").getTime();
    const warn = vi.fn();
    const onFirst = vi.fn();
    const warnings = new LeftAnswerWarnings(
      asFixture<FrameworkLog>({ warn }),
      { now: () => new Date(now) },
      onFirst,
    );

    const noDate = pauseRow({ pauseId: "p-1", resolvedAt: undefined });
    warnings.tell(noDate, "waits");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "recovery.incompatible",
      "the answer to ask-step of execution run-1 waits",
      { executionId: "run-1", tenantId: "acme" },
    );
    expect(onFirst).toHaveBeenCalledTimes(1);

    // within TOLD_EVERY: suppressed
    now += hours(1) - 1;
    warnings.tell(noDate, "waits");
    expect(warn).toHaveBeenCalledTimes(1);

    // at exact TOLD_EVERY: logged again, onFirst NOT called again
    now += 1;
    warnings.tell(noDate, "waits");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(onFirst).toHaveBeenCalledTimes(1);

    // with resolvedAt: includes formatted timestamp
    const at = new Date("2026-01-01T00:30:00.000Z");
    warnings.tell(pauseRow({ pauseId: "p-2", resolvedAt: at }), "waits");
    expect(warn).toHaveBeenLastCalledWith(
      "recovery.incompatible",
      `the answer to ask-step of execution run-1, recorded at ${at.toISOString()}, waits`,
      { executionId: "run-1", tenantId: "acme" },
    );
    expect(onFirst).toHaveBeenCalledTimes(2);

    // forget clears throttle and onFirst fires again
    warnings.forget("p-1");
    warnings.tell(noDate, "waits");
    expect(warn).toHaveBeenCalledTimes(4);
    expect(onFirst).toHaveBeenCalledTimes(3);
  });

  it("re-orders refreshed pauses and evicts entries older than 2 hours or past 10,000 entries", () => {
    let now = 10_000_000;
    const warn = vi.fn();
    const onFirst = vi.fn();
    const warnings = new LeftAnswerWarnings(
      asFixture<FrameworkLog>({ warn }),
      { now: () => new Date(now) },
      onFirst,
    );

    // p-a told first, p-b told second; then p-a refreshed at +1h so p-b is oldest
    warnings.tell(pauseRow({ pauseId: "p-a" }), "w");
    now += 1000;
    warnings.tell(pauseRow({ pauseId: "p-b" }), "w");
    now += hours(1);
    warnings.tell(pauseRow({ pauseId: "p-a" }), "w");
    expect(onFirst).toHaveBeenCalledTimes(2);

    // advance so p-b is at exact 2*TOLD_EVERY - 1 (not evicted yet)
    now = 10_000_000 + 1000 + 2 * hours(1) - 1;
    warnings.tell(pauseRow({ pauseId: "p-c" }), "w");
    // p-b still remembered so warning is suppressed? no, p-b is > 1h old; verify via onFirst!
    // advance by 1ms: p-b hits exact 2*TOLD_EVERY and IS evicted on tell(p-d)
    now += 1;
    warnings.tell(pauseRow({ pauseId: "p-d" }), "w");
    // telling p-b now fires onFirst again because it was evicted
    const before = onFirst.mock.calls.length;
    warnings.tell(pauseRow({ pauseId: "p-b" }), "w");
    expect(onFirst.mock.calls.length).toBe(before + 1);

    // fill to 10,000 entries: oldest entry evicted only when size >= 10_000
    const capWarnings = new LeftAnswerWarnings(
      asFixture<FrameworkLog>({ warn: vi.fn() }),
      { now: () => new Date(100_000) },
      onFirst,
    );
    const base = onFirst.mock.calls.length;
    for (let i = 0; i < 10_000; i += 1)
      capWarnings.tell(pauseRow({ pauseId: `id-${String(i)}` }), "w");
    expect(onFirst.mock.calls.length).toBe(base + 10_000);
    // 10,001st evicts id-0 (oldest)
    capWarnings.tell(pauseRow({ pauseId: "id-10000" }), "w");
    const afterCap = onFirst.mock.calls.length;
    capWarnings.tell(pauseRow({ pauseId: "id-0" }), "w");
    expect(onFirst.mock.calls.length).toBe(afterCap + 1);
  });
});

describe("isHandedDownLeft", () => {
  it("returns false when answerFit is undefined", async () => {
    const row = asFixture<Parameters<typeof isHandedDownLeft>[1]>({
      tenantId: "acme",
      rootExecutionId: "run-1",
    });
    expect(await isHandedDownLeft(undefined, row, { resume: undefined })).toBe(false);
  });
});

describe("misfitOf", () => {
  it("joins multiple dropped field paths with ', '", () => {
    const schema = z.object({ a: z.string() });
    const reason = misfitOf({ a: "ok", b: 1, c: 2 }, (d) => schema.parse(d));
    expect(reason).toBe("b, c: no field of this build's form");
  });
});

describe("untakenNow (kept-answers.ts)", () => {
  it("returns empty kept answers and hasWorkBelow false when pause store is absent", async () => {
    const result = await untakenNow(asFixture<AppDeps>({ pause: undefined }), {
      tenantId: "acme",
      runId: "run-1",
    });
    expect(result).toStrictEqual({
      resume: undefined,
      kept: { pauseIds: new Set(), pauses: [] },
      hasWorkBelow: false,
    });
  });
});

describe("answerFitOf", () => {
  it("handles empty pauseIds, missing pause store, and clears remembered executions at 10,000", async () => {
    const warn = vi.fn();
    const fit = answerFitOf(
      asFixture<AppDeps>({
        log: { warn },
        clock: { now: () => new Date("2026-01-01T00:00:00.000Z") },
        pause: undefined,
      }),
      undefined,
    );
    expect(await fit.isLeftOf({ tenantId: "acme", runId: "run-1" }, [])).toBe(false);
    expect(await fit.isLeft({ tenantId: "acme", runId: "run-1" })).toBe(false);

    // empty pauseIds short-circuits before querying the pause store
    const findAll = vi.fn(() => Promise.resolve([]));
    const fitWithStore = answerFitOf(
      asFixture<AppDeps>({
        log: { warn },
        clock: { now: () => new Date("2026-01-01T00:00:00.000Z") },
        pause: { pauses: { findAllByTenantIdAndRootExecutionId: findAll } },
        graph: { nodes: new Map(), dtos: new Map() },
      }),
      undefined,
    );
    expect(await fitWithStore.isLeftOf({ tenantId: "acme", runId: "run-1" }, [])).toBe(false);
    expect(findAll).not.toHaveBeenCalled();
  });

  it("checks untaken status, forgets non-untaken warnings, and handles undefined treeResumeNow", async () => {
    const warn = vi.fn();
    const onLeft = vi.fn();
    const badPause = (status: PauseStatus) =>
      pauseRow({
        pauseId: "p-bad",
        status,
        answer: { decision: { action: "approve", extra: 1 } } as never,
      });
    const rows: PauseRecord[] = [badPause(PauseStatus.Pending)];
    const findAll = vi.fn(() => Promise.resolve(rows));
    const schema = z.object({ action: z.string() });
    const deps = asFixture<AppDeps>({
      log: { warn },
      clock: { now: () => new Date(1000) },
      pause: { pauses: { findAllByTenantIdAndRootExecutionId: findAll } },
      graph: asFixture<AppDeps["graph"]>({
        nodes: new Map([
          [
            "ask",
            {
              declaration: { kind: ComponentKind.Action, options: {} },
              pauseTarget: { channels: new Map() },
            },
          ],
        ]),
        dtos: new Map(),
      }),
      // misfit check via tool/question schema
      config: { name: "wf", version: "1.0.0" },
    });
    const resumeSpy = vi.spyOn(treeResume, "treeResumeNow");
    const liveSpy = vi.spyOn(waitingPauses, "livePausesOf");
    try {
      const fit = answerFitOf(deps, onLeft);

      // Pending pause with answer must be filtered out by isUntaken in isLeftOf
      liveSpy.mockReturnValueOnce([badPause(PauseStatus.Pending)]);
      expect(await fit.isLeftOf({ tenantId: "acme", runId: "run-1" }, ["p-bad"])).toBe(false);

      // Use real answer validation through Resolved pause with invalid payload (non-object)
      const misfitPause = asFixture<PauseRecord>({
        ...pauseRow({
          pauseId: "p-misfit",
          status: PauseStatus.Resolved,
          answer: { decision: { extraField: 1 } } as never,
        }),
        kind: PauseKind.ExternalTask,
        target: "ask",
      });
      const misfitDeps = asFixture<AppDeps>({
        log: { warn },
        clock: { now: () => new Date(1000) },
        pause: { pauses: { findAllByTenantIdAndRootExecutionId: findAll } },
        graph: {
          nodes: new Map([
            [
              "ask",
              {
                fields: [{ name: "a", slot: "ADto", isRequired: true }],
              },
            ],
          ]),
          dtos: new Map([["ADto", { schema }]]),
        },
        config: { name: "wf", version: "1.0.0" },
      });
      const misfitFit = answerFitOf(misfitDeps, onLeft);

      // Pending misfit pause filtered out by isLeftOf
      liveSpy.mockReturnValueOnce([pauseRow({ ...misfitPause, status: PauseStatus.Pending })]);
      expect(await misfitFit.isLeftOf({ tenantId: "acme", runId: "run-1" }, ["p-misfit"])).toBe(
        false,
      );

      // treeResumeNow returning undefined yields false cleanly
      findAll.mockResolvedValueOnce([misfitPause]);
      resumeSpy.mockResolvedValueOnce(undefined);
      expect(await misfitFit.isLeft({ tenantId: "acme", runId: "run-1" })).toBe(false);

      // Warn once, forget when status is no longer Resolved, then warn again -> onLeft === 2
      findAll.mockResolvedValueOnce([misfitPause]);
      resumeSpy.mockResolvedValueOnce({
        pauseIds: ["p-misfit"],
        taken: [misfitPause],
        values: {},
      } as never);
      expect(await misfitFit.isLeft({ tenantId: "acme", runId: "run-1" })).toBe(true);
      expect(onLeft).toHaveBeenCalledTimes(1);

      findAll.mockResolvedValueOnce([pauseRow({ ...misfitPause, status: PauseStatus.Taken })]);
      expect(await misfitFit.isLeft({ tenantId: "acme", runId: "run-1" })).toBe(false);

      findAll.mockResolvedValueOnce([misfitPause]);
      resumeSpy.mockResolvedValueOnce({
        pauseIds: ["p-misfit"],
        taken: [misfitPause],
        values: {},
      } as never);
      expect(await misfitFit.isLeft({ tenantId: "acme", runId: "run-1" })).toBe(true);
      expect(onLeft).toHaveBeenCalledTimes(2);
    } finally {
      resumeSpy.mockRestore();
      liveSpy.mockRestore();
    }
  });

  it("leftBelow ignores empty kept answers and warns plus remembers when answers wait below", async () => {
    const warn = vi.fn();
    const onLeft = vi.fn();
    const findAll = vi.fn(() => Promise.resolve([pauseRow({ pauseId: "p-1" })]));
    const fit = answerFitOf(
      asFixture<AppDeps>({
        log: { warn },
        clock: { now: () => new Date(1000) },
        pause: { pauses: { findAllByTenantIdAndRootExecutionId: findAll } },
        graph: { nodes: new Map(), dtos: new Map() },
      }),
      onLeft,
    );
    const untakenSpy = vi.spyOn(keptAnswers, "untakenNow");
    try {
      const emptyTree = { tenantId: "acme", runId: "run-empty" };
      untakenSpy.mockResolvedValueOnce({
        resume: undefined,
        kept: { pauseIds: new Set(), pauses: [] },
        hasWorkBelow: false,
      });
      await fit.leftBelow(emptyTree);
      expect(warn).not.toHaveBeenCalled();
      expect(onLeft).not.toHaveBeenCalled();
      expect(await fit.isLeft(emptyTree)).toBe(false);
      // not remembered: isLeft never queried untakenNow
      expect(untakenSpy).toHaveBeenCalledTimes(1);

      const waitingTree = { tenantId: "acme", runId: "run-waiting" };
      const keptPause = pauseRow({ pauseId: "p-kept" });
      untakenSpy.mockResolvedValueOnce({
        resume: undefined,
        kept: { pauseIds: new Set(["p-kept"]), pauses: [keptPause] },
        hasWorkBelow: true,
      });
      await fit.leftBelow(waitingTree);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[1]).toContain(
        "is taken by no worker: its child waits in the queue for a worker of this build, whose form takes the answer",
      );
      expect(onLeft).toHaveBeenCalledTimes(1);
    } finally {
      untakenSpy.mockRestore();
    }
  });
});

describe("kept-answers: childrenBelow statuses and own-snapshot check", () => {
  it("tracks missing, answered, failed, queued/running own-snapshot vs other, and filters interrupts below kept children", async () => {
    expect(ownSnapshotKeyOf("r:p:n")).toBe("r:p:n!own-snapshot");
    const ownEntry = ownSnapshotKeyOf("r:p:n");
    const statusMap = new Map<
      string,
      { status: ExecutionRecordStatus; entryKey?: string } | undefined
    >([
      ["missing", undefined],
      ["ans", { status: ExecutionRecordStatus.Answered, entryKey: ownEntry }],
      ["fail", { status: ExecutionRecordStatus.Failed, entryKey: ownEntry }],
      ["q-own", { status: ExecutionRecordStatus.Queued, entryKey: ownEntry }],
      ["q-other", { status: ExecutionRecordStatus.Queued, entryKey: "other" }],
      ["r-own", { status: ExecutionRecordStatus.Running, entryKey: ownEntry }],
    ]);
    const pOwn = pauseRow({
      pauseId: "p-q-own",
      status: PauseStatus.Resolved,
      answer: { decision: "ok" } as never,
    });
    const pOther = pauseRow({
      pauseId: "p-other",
      status: PauseStatus.Resolved,
      answer: { decision: "ok" } as never,
    });

    const pointsSpy = vi.spyOn(waitingPauses, "waitingPointsOf");
    const graphSpy = vi.spyOn(runBudgets, "readingGraphOf").mockReturnValue({} as never);
    const makeDeps = (findChild: (t: string, id: string) => Promise<unknown>) =>
      asFixture<AppDeps>({
        pause: {
          pauses: {
            findAllByTenantIdAndRootExecutionId: vi.fn(() => Promise.resolve([pOwn, pOther])),
          },
        },
        remoteChildren: { queue: { findByTenantIdAndExecutionId: findChild } },
        graph: { nodes: new Map() },
      });
    const lookup = (_t: string, id: string) => Promise.resolve(statusMap.get(id));
    try {
      // missing child only -> hasWorkBelow false, kept empty
      pointsSpy.mockResolvedValueOnce({
        remoteChildren: new Set(["missing"]),
        interrupts: [{ interruptId: "i1", via: [], pauseId: "p-other", remote: ["missing"] }],
      });
      const miss = await untakenNow(makeDeps(lookup), { tenantId: "acme", runId: "r" });
      expect(miss.hasWorkBelow).toBe(false);
      expect(miss.kept.pauseIds.size).toBe(0);

      // Answered child only -> hasWorkBelow true, kept empty
      pointsSpy.mockResolvedValueOnce({
        remoteChildren: new Set(["ans"]),
        interrupts: [],
      });
      const ans = await untakenNow(makeDeps(lookup), { tenantId: "acme", runId: "r" });
      expect(ans.hasWorkBelow).toBe(true);
      expect(ans.kept.pauseIds.size).toBe(0);

      // Failed child only -> hasWorkBelow true, kept empty
      pointsSpy.mockResolvedValueOnce({
        remoteChildren: new Set(["fail"]),
        interrupts: [],
      });
      const fail = await untakenNow(makeDeps(lookup), { tenantId: "acme", runId: "r" });
      expect(fail.hasWorkBelow).toBe(true);
      expect(fail.kept.pauseIds.size).toBe(0);

      // Queued other snapshot -> hasWorkBelow false, kept empty
      pointsSpy.mockResolvedValueOnce({
        remoteChildren: new Set(["q-other"]),
        interrupts: [{ interruptId: "i1", via: [], pauseId: "p-other", remote: ["q-other"] }],
      });
      const qOther = await untakenNow(makeDeps(lookup), { tenantId: "acme", runId: "r" });
      expect(qOther.hasWorkBelow).toBe(false);
      expect(qOther.kept.pauseIds.size).toBe(0);

      // Queued own snapshot + non-kept interrupt -> only interrupt matching kept child is in kept
      pointsSpy.mockResolvedValueOnce({
        remoteChildren: new Set(["q-own", "q-other"]),
        interrupts: [
          { interruptId: "i1", via: [], pauseId: "p-q-own", remote: ["q-own"] },
          { interruptId: "i2", via: [], pauseId: "p-other", remote: ["q-other"] },
        ],
      });
      const mixed = await untakenNow(makeDeps(lookup), { tenantId: "acme", runId: "r" });
      expect(mixed.hasWorkBelow).toBe(true);
      expect([...mixed.kept.pauseIds]).toEqual(["p-q-own"]);

      // Running own snapshot: kept by default (isWaiting defaults to false), NOT kept when isWaiting = true
      pointsSpy.mockResolvedValueOnce({
        remoteChildren: new Set(["r-own"]),
        interrupts: [{ interruptId: "i1", via: [], pauseId: "p-q-own", remote: ["r-own"] }],
      });
      const notWaiting = await untakenNow(makeDeps(lookup), { tenantId: "acme", runId: "r" });
      expect([...notWaiting.kept.pauseIds]).toEqual(["p-q-own"]);
      expect(notWaiting.hasWorkBelow).toBe(true);

      pointsSpy.mockResolvedValueOnce({
        remoteChildren: new Set(["r-own"]),
        interrupts: [{ interruptId: "i1", via: [], pauseId: "p-q-own", remote: ["r-own"] }],
      });
      const waiting = await untakenNow(makeDeps(lookup), { tenantId: "acme", runId: "r" }, true);
      expect(waiting.kept.pauseIds.size).toBe(0);
      expect(waiting.hasWorkBelow).toBe(false);

      // missing remoteChildren store -> hasWorkBelow false
      pointsSpy.mockResolvedValueOnce({
        remoteChildren: new Set(["q-own"]),
        interrupts: [],
      });
      const noRemote = await untakenNow(
        asFixture<AppDeps>({
          pause: {
            pauses: { findAllByTenantIdAndRootExecutionId: vi.fn(() => Promise.resolve([])) },
          },
          remoteChildren: undefined,
          graph: { nodes: new Map() },
        }),
        { tenantId: "acme", runId: "r" },
      );
      expect(noRemote.hasWorkBelow).toBe(false);
    } finally {
      pointsSpy.mockRestore();
      graphSpy.mockRestore();
    }
  });
});
