import type { OpenedRoot } from "../../../src/app/enqueue-row.js";
import { keysOf } from "../../../src/app/erase-scope.js";
import type { GivenUpRoot, NamedRoot, ScheduledRoots } from "../../../src/app/scheduled-root.js";
import { isRootLive } from "../../../src/app/scheduled-root-look.js";
import { definedOf } from "../../../src/infrastructure/clock.js";
import { ErasureKind, type ErasureScope } from "../../../src/infrastructure/execution-erasure.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import type {
  ScheduleRecord,
  ScheduleRepository,
} from "../../../src/infrastructure/schedule.repository.js";
import { manualSlotKeyOf } from "../../../src/app/manual-slot-key.js";
import { ScheduleOverlapPolicy } from "../../../src/schedules/schedule-policies.js";
import type { ScheduleFiringParts } from "../../../src/schedules/schedule-evaluation.js";
import { slotKeyOf } from "../../../src/schedules/schedule-fire.js";
import type { ScheduleReport } from "../../../src/schedules/schedule-report.js";
import { queuedRoot } from "../../../src/testing/contracts/queued-root.js";
import type { Milliseconds } from "../../../src/units/index.js";
import { recordingLog, type SeenLogEntry } from "../../helpers/log.js";
import {
  APPLICATION,
  HOLD,
  KEY,
  WorldInstance,
  type Gate,
  type Version,
} from "./firing-world-instance.js";
import { SetBackClock, storesOf, type StoreKind, type WorldStores } from "./firing-world-stores.js";

/**
 * Instances that fire one schedule over one set of real stores (#1615). A root runs without any record of it: only the queue's row says that it was there.
 */

export interface StartedRun extends NamedRoot {
  /** The instant of its slot. */
  readonly slotAt: number;
  readonly at: number;
}

const { Cancelled, Answered } = ExecutionRecordStatus;

export class FiringWorld {
  readonly clock = new SetBackClock(new Date("2026-01-05T09:00:30.000Z"));
  readonly stores: WorldStores;
  /** Every root a worker began, in order. */
  readonly started: StartedRun[] = [];
  readonly reports: ScheduleReport[] = [];
  /** The trees asked to end, and the erased ones. */
  readonly cancelled = new Set<string>();
  readonly erasedTrees = new Set<string>();
  /** The runs an operator started. */
  readonly byHand = new Set<string>();
  /** The slots reserved beside the live run the row named. */
  readonly besides: string[] = [];
  /** The executions that were cancelled after they had been written down as started. */
  readonly wronglyCancelled = new Set<string>();
  /** The executions a claimer was told are given up: none of them ever starts. */
  readonly givenUp = new Set<string>();
  readonly #log = recordingLog();
  #ids = 0;

  /** `hasFiles`: a root's input has files, whose store refuses an erased tree when the root is opened again. */
  constructor(
    kind: StoreKind,
    private readonly hasFiles = false,
  ) {
    this.stores = storesOf(kind, this.clock);
  }

  get entries(): readonly SeenLogEntry[] {
    return this.#log.entries;
  }

  instance(version: Version, name = "instance"): WorldInstance {
    return new WorldInstance(this, version, name);
  }

  async row(): Promise<ScheduleRecord> {
    const [row] = await this.stores.schedules.list(APPLICATION);
    return definedOf(row, "the schedule is in the store");
  }

  /** A worker takes the next root and begins it, unless its tree was cancelled; `undefined`: none waits. */
  async works(): Promise<StartedRun | undefined> {
    const root = await this.stores.queue.claimNextQueued();
    if (root === undefined) return undefined;
    const { tenantId, executionId } = root;
    if (this.cancelled.has(executionId)) {
      await this.ends({ tenantId, executionId }, Cancelled);
      return undefined;
    }
    const slotAt = Number(root.scheduleSlotKey?.split(":")[2]);
    const run = { tenantId, executionId, slotAt, at: this.clock.now().getTime() };
    if (!this.byHand.has(executionId)) this.started.push(run);
    return run;
  }

  /** An operator starts a run, and it is named when no other is going (`app.triggerScheduleNow`). */
  async triggered(): Promise<NamedRoot> {
    const { queue, schedules } = this.stores;
    const { tenantId, activeExecutionId: instead } = await this.row();
    const executionId = `m-${String((this.#ids += 1))}`;
    this.byHand.add(executionId);
    const scheduleSlotKey = manualSlotKeyOf(APPLICATION, KEY.schedule, executionId);
    await queue.enqueue(
      queuedRoot(executionId, { tenantId, threadId: `th-${executionId}`, scheduleSlotKey }),
    );
    if (instead === undefined || !(await this.#isLive({ tenantId, executionId: instead })))
      await schedules.nameActive(KEY, { tenantId, executionId, instead });
    return { tenantId, executionId };
  }

  /** The slot reserved, and whether it was beside a run its overlap policy waits for. */
  async #reserves(mayOverlap: boolean, ...args: Parameters<ScheduleRepository["reserveFire"]>) {
    const { schedules } = this.stores;
    const { tenantId, activeExecutionId: active = "" } = await this.row();
    const isBeside = !mayOverlap && (await this.#isLive({ tenantId, executionId: active }));
    const outcome = await schedules.reserveFire(...args);
    if (isBeside && outcome.kind === "reserved")
      this.besides.push(`${args[1].executionId} was reserved beside ${active}`);
    return outcome;
  }

  /** As the application asks; the record of every run went before its row, as with a thread whose TTL is shorter than the row's. */
  #isLive(root: NamedRoot): Promise<boolean> {
    return isRootLive(
      { rootQueue: this.stores.queue, statusOf: () => Promise.resolve(undefined) },
      root,
    );
  }

  /** A root nobody reserved holds the slot: a store that lost the schedule's row. */
  async takesSlot({ tenantId, executionId }: NamedRoot, slotAt: number): Promise<void> {
    const scheduleSlotKey = slotKeyOf(APPLICATION, KEY.schedule, new Date(slotAt));
    await this.stores.queue.enqueue(queuedRoot(executionId, { tenantId, scheduleSlotKey }));
  }

  ends({ tenantId, executionId }: NamedRoot, status = Answered): Promise<boolean> {
    return this.stores.queue.completeByTenantIdAndExecutionId(tenantId, executionId, status);
  }

  /** Every root that waits is run to its end. */
  async worksOff(): Promise<void> {
    while ((await this.stores.queue.countByStatus()).queued > 0) {
      const run = await this.works();
      if (run !== undefined) await this.ends(run);
    }
  }

  /** The retention at its shortest, or `after` so long: no row goes that ended less long ago than a claim holds. */
  async sweeps(after: Milliseconds = HOLD): Promise<void> {
    const cutoff = new Date(this.clock.now().getTime() - after);
    const { queue, schedules } = this.stores;
    await queue.deleteExpiredBefore(cutoff, await schedules.findReservedRoots());
    await schedules.deleteFiresBefore(APPLICATION, cutoff);
  }

  async erases(scope: ErasureScope): Promise<void> {
    const { queue, schedules, leases } = this.stores;
    const target = { scope, keys: () => keysOf({ leases }, scope) };
    for (const root of (await target.keys()).roots) this.erasedTrees.add(root);
    if (scope.kind === ErasureKind.Tenant) await schedules.eraseData(target);
    await queue.eraseData(target);
    if (scope.kind !== ErasureKind.Tenant) await schedules.eraseData(target);
  }

  /** How many slots the committed looks said started nothing, by reason. */
  skipped(): Readonly<Record<string, number>> {
    const sums: Record<string, number> = {};
    for (const { skipped } of this.reports)
      for (const [reason, count] of Object.entries(skipped))
        sums[reason] = (sums[reason] ?? 0) + count;
    return sums;
  }

  partsFor(schedules: ScheduleFiringParts["schedules"], gate: Gate): ScheduleFiringParts {
    const { schedules: store } = this.stores;
    const roots = this.#roots(gate);
    const mayOverlap = [...schedules.values()].some(
      ({ meta }) => meta.overlapPolicy === ScheduleOverlapPolicy.AllowParallel,
    );
    return {
      ...{ application: APPLICATION, schedules, timer: this.clock, log: this.#log.log },
      stopping: new AbortController().signal,
      onReport: (report) => this.reports.push(report),
      store: {
        reserveFire: (...args) => gate("reserveFire", () => this.#reserves(mayOverlap, ...args)),
        commitEvaluation: (...args) =>
          gate("commitEvaluation", () => store.commitEvaluation(...args)),
        holdReservation: (...args) => gate("holdReservation", () => store.holdReservation(...args)),
        giveUpReservation: (...args) =>
          gate("giveUpReservation", () => store.giveUpReservation(...args)),
      },
      roots: {
        of: () => Promise.resolve(roots),
        isThere: async (root) => {
          const row = await this.#rowOf(root);
          return row !== undefined && row.erased !== true;
        },
        isLive: (root) => this.#isLive(root),
        waitingOf: () => Promise.resolve(undefined),
      },
    };
  }

  #rowOf({ tenantId, executionId }: NamedRoot) {
    return this.stores.queue.findByTenantIdAndExecutionId(tenantId, executionId);
  }

  /** What `scheduledRootsOf` does with the stores, without a workflow behind it. */
  #roots(gate: Gate): ScheduledRoots {
    const { queue, leases } = this.stores;
    return {
      open: async ({
        slotKey,
        isKeptSlot,
        tenant,
        enqueueUntil,
        executionId = `e-${String((this.#ids += 1))}`,
      }) => {
        if (this.hasFiles && this.erasedTrees.has(executionId))
          return { kind: "erased", executionId };
        const tenantId = (tenant as { tenantId?: string } | undefined)?.tenantId ?? "default";
        const threadId = `th-${executionId}`;
        await leases.claimExecutionId({ executionId, tenantId, threadId, ownerId: undefined });
        const row = queuedRoot(executionId, {
          tenantId,
          threadId,
          scheduleSlotKey: isKeptSlot === true ? `${slotKey}:${executionId}` : slotKey,
          enqueueUntil,
        });
        return { kind: "opened", root: { tenantId, executionId, threadId, row } as OpenedRoot };
      },
      enqueue: (root) =>
        gate("enqueue", async () => {
          if (this.erasedTrees.has(root.executionId)) return { kind: "erased" };
          const outcome = await queue.enqueue(root.row);
          if (outcome.kind === "slot-taken")
            return { kind: "taken", executionId: outcome.executionId };
          return outcome.kind === "erased" || outcome.kind === "late"
            ? outcome
            : { kind: "queued" };
        }),
      drop: () => Promise.resolve(),
      giveUp: async (root) => {
        const outcome = await this.#givesUp(gate, root);
        if (outcome === "given-up") this.givenUp.add(root.executionId);
        return outcome;
      },
    };
  }

  async #givesUp(gate: Gate, { tenantId, executionId }: NamedRoot): Promise<GivenUpRoot> {
    const isMarked = await gate("mark", () => {
      // as both stores do: an erased tree takes no mark
      if (this.erasedTrees.has(executionId)) return Promise.resolve(false);
      const isStarted = this.reports.some(({ fired }) => fired?.executionId === executionId);
      if (isStarted && !this.cancelled.has(executionId)) this.wronglyCancelled.add(executionId);
      this.cancelled.add(executionId);
      return Promise.resolve(true);
    });
    if (!isMarked) return "erased";
    const row = await this.#rowOf({ tenantId, executionId });
    if (row === undefined || row.status === Cancelled) return "given-up";
    const isWithdrawn = await gate("withdraw", () =>
      this.stores.queue.withdrawQueuedByExecutionId(tenantId, executionId),
    );
    return isWithdrawn ? "given-up" : "queued";
  }
}
