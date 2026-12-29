/**
 * #1609: the controls of a thread reach its live root however many newer records the thread has. Each read the last 20
 * records and then kept the live ones, so 20 roots queued behind a run hid it: a cancel answered and the run went on, a
 * pause froze only what waited, an unpause said `NotPaused` and the tree stayed frozen.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { InterruptMode, PauseRequestState } from "../../src/app/interrupt-types.js";
import { ExecutionStatus, type ExecutionOutput } from "../../src/app/types.js";
import type { AnyTenantApp } from "../../src/app/types.js";
import { ExecutionLeaseRepository, ExecutionRole, HoldReason } from "../../src/index.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  Apply,
  JobSearchApplication,
  resetSeen,
  Searcher,
  SearchStart,
  seen,
  Shortlist,
  ShortlistDto,
} from "./fixtures/run-input.workflow.js";

const test = testWith(JobSearchApplication, {
  instances: [
    { role: ExecutionRole.Api },
    { role: ExecutionRole.Api },
    { role: ExecutionRole.Ingress },
  ],
});
const INPUT = { text: "find", limit: 3 };
const THREAD = "t";
/** More than one page of the thread's records: no window of a fixed size finds the root. */
const QUEUED = 101;

beforeEach(resetSeen);
afterEach(() => {
  vi.restoreAllMocks();
});

const treeOf = (rootExecutionId: string) => ({ tenantId: "default", rootExecutionId });

const statusOf = async (app: TestApp, executionId: string): Promise<string | undefined> =>
  (await app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", executionId))
    ?.status;

async function queueBehind([, , ingress]: readonly TestApp[]): Promise<void> {
  if (ingress === undefined) throw new Error("the third instance is the ingress");
  for (let i = 0; i < QUEUED; i += 1)
    await ingress.enqueue(SearchStart, INPUT as never, { threadId: THREAD });
}

describe("#1609: a root that rests at an approval, behind more queued roots than one page of records", () => {
  /** The thread's first root rests at the tool's approval; the others wait in the queue behind it. */
  async function resting(
    apps: readonly TestApp[],
    script: () => void,
    beforeQueue: () => Promise<unknown> = () => Promise.resolve(),
  ): Promise<ExecutionOutput> {
    for (const app of apps) await app.ready();
    script();
    const paused = await execute(apps[0] as never, SearchStart, INPUT, { threadId: THREAD });
    expect(paused.status).toBe(ExecutionStatus.Paused);
    await beforeQueue();
    await queueBehind(apps);
    return paused;
  }

  test("app.unpause lifts its freeze: the approval is answered and the run ends", async ({
    app,
    apps,
    mockModel,
  }) => {
    const paused = await resting(
      apps,
      () =>
        mockModel(Searcher).thenReturn(
          callTool(Apply, { text: "x" }),
          replyWith(ShortlistDto, { text: "done" }),
        ),
      () => app.pause(THREAD),
    );

    const unpaused = await app.unpause(THREAD);

    expect(unpaused).toMatchObject({
      status: ExecutionStatus.Paused,
      executionId: paused.executionId,
      isExternallyPaused: false,
    });
    const [pending] = paused.status === ExecutionStatus.Paused ? paused.pending : [];
    const done = await app.resume({
      pauseId: pending?.pauseId ?? "",
      decision: { approved: true },
    });
    expect(done.status).toBe(ExecutionStatus.Finished);
  });

  test("app.pause freezes it too, not only what waits in the queue", async ({
    app,
    apps,
    mockModel,
  }) => {
    const paused = await resting(apps, () =>
      mockModel(Searcher).thenReturn(callTool(Apply, { text: "x" })),
    );

    expect(await app.pause(THREAD)).toStrictEqual({ state: PauseRequestState.Paused });

    const leases = app.resolve(ExecutionLeaseRepository);
    expect((await leases.pauseOf(treeOf(paused.executionId))).pause).toBeDefined();
  });

  describe.each([
    ["cancel", ExecutionRecordStatus.Cancelled],
    ["stop", ExecutionRecordStatus.Stopped],
  ] as const)("app.%s", (command, ended) => {
    test("ends it", async ({ app, apps, mockModel }) => {
      const paused = await resting(apps, () =>
        mockModel(Searcher).thenReturn(callTool(Apply, { text: "x" })),
      );

      await app[command](THREAD);

      expect(await statusOf(app, paused.executionId)).toBe(ended);
      expect(seen.tools).toEqual([]);
    });
  });

  test("app.steer records its directive on it", async ({ app, apps, mockModel }) => {
    const paused = await resting(apps, () =>
      mockModel(Searcher).thenReturn(callTool(Apply, { text: "x" })),
    );

    const steered = await app.steer(THREAD, { actor: { id: "ops" }, instruction: "be brief" });

    expect(steered).toMatchObject({ executionId: paused.executionId, unpaused: false });
  });

  test("app.listHeld by the thread names its hold", async ({ app, apps, mockModel }) => {
    const paused = await resting(apps, () =>
      mockModel(Searcher).thenReturn(callTool(Apply, { text: "x" })),
    );
    await app
      .resolve(ExecutionLeaseRepository)
      .raiseFrameworkHold(treeOf(paused.executionId), { reason: HoldReason.CheckpointUnreadable });

    const held = await app.listHeld({ threadId: THREAD });

    expect(held.items.map((one) => one.executionId)).toEqual([paused.executionId]);
  });
});

describe("#1609: a root that runs on another instance, behind more queued roots than one page of records", () => {
  const turns = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  /** What `command` made of a root that is in its action while the caller asks: how the run ended. */
  async function askedWhileRunning(
    { apps, clock }: { readonly apps: readonly TestApp[]; readonly clock: VirtualClock },
    command: (caller: never) => Promise<unknown>,
    caller: number,
  ): Promise<string> {
    for (const app of apps) await app.ready();
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      vi.spyOn(Shortlist.prototype, "execute").mockImplementation(async () => {
        resolve();
        await gate;
      });
    });
    const run = execute(apps[0] as never, SearchStart, INPUT, { threadId: THREAD });
    await reached;
    await queueBehind(apps);

    const asked = command(apps[caller] as never);
    await turns(300);
    // the holder reads the mark at its next renewal
    await clock.advance(seconds(15));
    await turns(300);
    open();
    await asked;
    return (await run).status;
  }

  describe.each([
    ["another worker instance", 1],
    ["an ingress", 2],
  ] as const)("asked from %s", (_name, caller) => {
    test("app.pause freezes it in its step", async ({ apps, clock, mockModel }) => {
      mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
      const pause = (app: AnyTenantApp) => app.pause(THREAD, { mode: InterruptMode.Immediate });

      expect(await askedWhileRunning({ apps, clock }, pause, caller)).toBe(ExecutionStatus.Paused);
    });

    test("app.cancel ends it as cancelled", async ({ apps, clock, mockModel }) => {
      mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
      const cancel = (app: AnyTenantApp) => app.cancel(THREAD);

      expect(await askedWhileRunning({ apps, clock }, cancel, caller)).toBe(
        ExecutionStatus.Cancelled,
      );
    });

    test("app.stop ends it as stopped", async ({ apps, clock, mockModel }) => {
      mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
      const stop = (app: AnyTenantApp) => app.stop(THREAD);

      expect(await askedWhileRunning({ apps, clock }, stop, caller)).toBe(ExecutionStatus.Stopped);
    });
  });
});
