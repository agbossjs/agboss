import type { WakeAnswered, WakeParked } from "../app/answered-wake.js";
import type { CloseOrphanTree } from "../app/orphan-tree.js";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "./execution-record.repository.js";
import type { ChildExecutionQueueRepository } from "./child-execution-queue.repository.js";
import { isEndedStatus } from "./ended-status.js";
import type { PausedExecutionRepository } from "./paused-execution.repository.js";
import { PauseStatus } from "./pause-record.js";

/**
 * The orphan look of the recovery sweep (#939, #910 I13): a tree that ended while one of its pauses
 * stayed open — its instance died between the end's writes — is found through the open pauses, a
 * page per sweep, and its end finished under its lease. Every open pause is visited at least once
 * per `ceil(open / PAGE)` sweeps: the cursor is this instance's, and wraps after the last page.
 * The same look wakes a root left `paused` beside an answer no pass took (#1187, `answered-wake.ts`):
 * its record marked `running` under its lease, recovery's to continue.
 */

/** How many open pauses one look reads. */
export const ORPHAN_PAGE = 50;

/** What the look reads and closes. */
export interface OrphanSources {
  readonly pauses: Pick<PausedExecutionRepository, "findOpenAfter">;
  /** The roots' records: the one a tree's root wrote tells whether it ended. */
  readonly records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">;
  /** Each workflow's ending of an orphaned tree, by the bundle its records name. */
  readonly orphans: ReadonlyMap<string, CloseOrphanTree>;
  /** Each workflow's wake of a `paused` root beside an untaken answer (#1187), by bundle. */
  readonly wakes?: ReadonlyMap<string, WakeAnswered> | undefined;
  /**
   * The wake of a `paused` root an `app.unpause` died on (#1341c): each workflow's by bundle, and the
   * records it pages through by status (a parked tree has no open pause for the look to find).
   */
  readonly parked?:
    | {
        readonly wakes: ReadonlyMap<string, WakeParked>;
        readonly list: Pick<ExecutionRecordRepository, "findByStatus">;
      }
    | undefined;
  /** The children on other instances (#1892): what finds an ended tree that has no open pause. */
  readonly children?: Pick<ChildExecutionQueueRepository, "findOpen"> | undefined;
  /** Where a tree whose end failed is told (it is looked at again at its next visit), or one only another build can end (`isIncompatible`). */
  readonly report: (text: string, isIncompatible?: boolean) => void;
}

const RESTING: string = ExecutionRecordStatus.Paused;

/** The root of a pause or a child: what the look reads its record by. */
interface PauseRoot {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/** What is told of an ended tree this instance cannot close (#1876): retention keeps it until its pause is closed. */
const unclosableOf = ({ rootExecutionId }: PauseRoot, workflow: string): string =>
  `execution ${rootExecutionId} ended with an open pause that this instance cannot close: workflow ${workflow} is not in it. Its record and its lease are kept until an application with that workflow runs on this store`;

/** The same of an ended tree whose children are still in the queue (#1892). */
const unremovableOf = ({ rootExecutionId }: PauseRoot, workflow: string): string =>
  `execution ${rootExecutionId} ended with open children that this instance cannot remove: workflow ${workflow} is not in it. Their rows stay until an application with that workflow runs on this store`;

const rootKeyOf = (root: PauseRoot): string => `${root.tenantId}\0${root.rootExecutionId}`;

/** One instance's look: its cursor, and one page of open pauses per call. */
export class OrphanLook {
  #cursor: string | undefined;
  /** Where the look at the `paused` records stopped (#1341c): the record's id, wrapping after the last page. */
  #parkedCursor: string | undefined;

  /** Where the look at the open children stopped (#1892), wrapping after the last page. */
  #childCursor: string | undefined;

  constructor(private readonly sources: OrphanSources) {}

  /** The look at the open pauses, then the one at the open children (#1892), each as `lookSafely` says. */
  async lookAllSafely(isStopped: () => boolean): Promise<void> {
    await this.lookSafely(isStopped);
    await this.lookChildrenSafely(isStopped);
  }

  /** One look; a store that fails is reported, and asked again at the next look. */
  async lookSafely(isStopped: () => boolean): Promise<void> {
    try {
      await this.look(isStopped);
    } catch (error) {
      this.sources.report(`recovery could not look for orphaned pauses: ${String(error)}`);
    }
  }

  /** `lookChildren`; a store that fails is reported, and asked again at the next look. */
  async lookChildrenSafely(isStopped: () => boolean): Promise<void> {
    try {
      await this.lookChildren(isStopped);
    } catch (error) {
      this.sources.report(`recovery could not look for orphaned children: ${String(error)}`);
    }
  }

  /** `lookParked`; a store that fails is reported, and asked again at the next look. */
  async lookParkedSafely(isStopped: () => boolean): Promise<void> {
    try {
      await this.lookParked(isStopped);
    } catch (error) {
      this.sources.report(`recovery could not look for parked executions: ${String(error)}`);
    }
  }

  /**
   * Reads one page of open pauses: finishes the end of every ended tree among them and of every
   * resting one whose cancel nobody finished (#1152), and wakes every other `paused` root beside an
   * answer recorded and not taken yet (#1187).
   */
  async look(isStopped: () => boolean): Promise<void> {
    const page = await this.sources.pauses.findOpenAfter(this.#cursor, ORPHAN_PAGE);
    this.#cursor = page.next;
    const roots = new Map(page.pauses.map((pause) => [rootKeyOf(pause), pause]));
    const answered = new Set(
      page.pauses.filter((pause) => pause.status === PauseStatus.Resolved).map(rootKeyOf),
    );
    for (const [key, root] of roots) {
      if (isStopped()) return;
      try {
        await this.#visit(root, answered.has(key));
      } catch (error) {
        const text = `the end of execution ${root.rootExecutionId} could not be finished`;
        this.sources.report(`${text}: ${String(error)}`);
      }
    }
  }

  /**
   * One page of the `Queued` and `Running` children (#1892): a tree whose instance died between its root's end and the removal
   * of its children has no open pause to be found by, and its rows would stay for ever. The end of each ended root among them
   * is finished under its lease; a root at work, at rest or with no record here is left alone.
   */
  async lookChildren(isStopped: () => boolean): Promise<void> {
    const { children, records, orphans } = this.sources;
    if (children === undefined) return;
    const page = await children.findOpen(ORPHAN_PAGE, this.#childCursor);
    this.#childCursor = page.nextCursor;
    const roots = new Map(page.items.map((child) => [rootKeyOf(child), child]));
    for (const root of roots.values()) {
      if (isStopped()) return;
      try {
        const record = await records.findByTenantIdAndRunId(root.tenantId, root.rootExecutionId);
        if (record === undefined || !isEndedStatus(record.status)) continue;
        const close = orphans.get(record.workflow);
        if (close === undefined) this.sources.report(unremovableOf(root, record.workflow), true);
        await close?.(record);
      } catch (error) {
        const text = `the end of execution ${root.rootExecutionId} could not be finished`;
        this.sources.report(`${text}: ${String(error)}`);
      }
    }
  }

  /**
   * One page of the `paused` records, found by their status and not through the open pauses: a tree
   * parked by `app.pause` has none (#1341c). One whose cancel or stop only left its request — its
   * instance died after the mark, or is an `Ingress` (#1614) — is ended (#1152): no other look finds
   * it. One an `app.unpause` died on — the freeze lifted, the record still `paused` — is marked
   * `running` (`wakeParked`), recovery's to continue in the same sweep after the next. Run after the
   * sweep's own look at the `running` records, so that no tree is woken into the very sweep that read
   * them (a resume that marks its record `running` meanwhile is never recovered under it). A store that fails is reported by `lookParkedSafely`.
   */
  async lookParked(isStopped: () => boolean): Promise<void> {
    const { parked } = this.sources;
    if (parked === undefined || parked.wakes.size === 0) return;
    const page = await parked.list.findByStatus({
      status: ExecutionRecordStatus.Paused,
      limit: ORPHAN_PAGE,
      ...(this.#parkedCursor === undefined ? {} : { cursor: this.#parkedCursor }),
    });
    this.#parkedCursor = page.nextCursor;
    for (const record of page.items) {
      if (isStopped()) return;
      try {
        await this.#endOrWake(record, parked.wakes);
      } catch (error) {
        const text = `the parked execution ${record.runId ?? record.id} could not be ended or woken`;
        this.sources.report(`${text}: ${String(error)}`);
      }
    }
  }

  /** A parked root whose cancel or stop was requested is ended; any other is offered to its wake. */
  async #endOrWake(
    record: Parameters<WakeParked>[0],
    wakes: ReadonlyMap<string, WakeParked>,
  ): Promise<void> {
    if ((await this.sources.orphans.get(record.workflow)?.(record)) === true) return;
    await wakes.get(record.workflow)?.(record);
  }

  /**
   * One root of the page: its end finished when it ended; when it rests, ended when its cancel was
   * requested, else woken beside an untaken answer.
   */
  async #visit(root: PauseRoot, isAnswered: boolean): Promise<void> {
    const { records, orphans, wakes } = this.sources;
    // a root with no record (another application's tree on a shared store) is skipped
    const record = await records.findByTenantIdAndRunId(root.tenantId, root.rootExecutionId);
    if (record === undefined) return;
    if (isEndedStatus(record.status)) return this.#close(root, record);
    if (record.status !== RESTING) return;
    // a resting tree with a cancel nobody finished is ended (#1152), never woken; else an answer
    // recorded and not taken wakes it (#1187)
    const isCancelled = (await orphans.get(record.workflow)?.(record)) === true;
    if (!isCancelled && isAnswered) await wakes?.get(record.workflow)?.(record);
  }

  /** Finishes the end of an ended root, or tells of one only another build can close. */
  async #close(root: PauseRoot, record: Parameters<CloseOrphanTree>[0]): Promise<void> {
    const close = this.sources.orphans.get(record.workflow);
    // told once per tree: the sweep's log knows the text again
    if (close === undefined) this.sources.report(unclosableOf(root, record.workflow), true);
    await close?.(record);
  }
}

/** The look of an instance that can end orphaned trees (`undefined` without the workflows' endings). */
export function orphanLookOf(
  sources: Omit<OrphanSources, "orphans" | "report"> & {
    readonly orphans?: OrphanSources["orphans"] | undefined;
  },
  report: OrphanSources["report"],
): OrphanLook | undefined {
  const { orphans } = sources;
  return orphans === undefined ? undefined : new OrphanLook({ ...sources, orphans, report });
}
