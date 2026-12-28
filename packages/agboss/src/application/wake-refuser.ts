import { isHandedOver } from "../app/handed-over.js";
import type { OwnBuild } from "../app/own-build.js";
import type { BuildRef } from "../turns/index.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease-contract.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import {
  REFUSED_BY_BUILD,
  REFUSED_BY_FAILURE,
  REFUSED_ERASURE,
} from "../infrastructure/wake-refusal-waits.js";
import {
  WakeRefusalKind,
  WakeRefusalReason,
  type RefusalWait,
  type WakeRow,
} from "../infrastructure/wake-refusals.js";

/**
 * What a worker keeps of the work it looked at and did not do (#786). One rule: nothing a worker has just refused stays due as it
 * was. What this build may not do or cannot read, its own pool is not woken for; what was tried and failed, no pool is until the
 * next attempt.
 * The looks and the claims meet the row at every tick as before. A refusal that cannot be written is only logged: the row stays
 * demand, and a pool that is awake for nothing loses no work.
 */
export interface WakeRefuser {
  /** The row's version now, to read before the look at it; `undefined`: gone, unreadable, or a store that keeps no refusals. */
  seen(row: WakeRow): Promise<string | undefined>;
  /** This build may not do the work of `row`, as it was at `version`. */
  leftByBuild(
    row: RefusedRow,
    version: string | undefined,
    reason: WakeRefusalReason,
  ): Promise<void>;
  /** This instance lacks what the work needs (a key, a codec): refused for its own build, and tried again as a failure is. */
  blockedHere(row: RefusedRow): Promise<void>;
  /** The work of `row` was tried and failed, or waits for what no build can give; `wait`: its worker's own pauses, the kind's when none. */
  failed(row: RefusedRow, reason: WakeRefusalReason, wait?: RefusalWait): Promise<void>;
  /** Runs `work` on a root and keeps its refusal; the error goes on to the caller. */
  attempted<T>(tree: ExecutionTree, attempt: RootAttempt, work: () => Promise<T>): Promise<T>;
}

/** What an instance's workers refuse work with. */
export interface RefusingParts {
  /** The instance's build (#1465): one that registered none (an operator's read) runs no worker. */
  readonly ownBuild?: OwnBuild | undefined;
  /** What the instance keeps of work it looked at and did not do (#786). */
  readonly refuser?: WakeRefuser | undefined;
}

/** A row and the tree its refusal goes with. */
export interface RefusedRow extends WakeRow {
  readonly rootExecutionId: string;
}

/** What an attempt at a root is known by. */
export interface RootAttempt {
  /** The instance's stop: what it cut short was not refused. */
  readonly signal?: AbortSignal | undefined;
  /** The root ended: only its end is left to finish. */
  readonly isEnded?: boolean | undefined;
}

/** What the refusals need of the lease store: every part is optional until each store has it. */
export type RefusalStore = Pick<
  ExecutionLeaseRepository,
  "wakeVersionOf" | "refuseWake" | "isCancelRequested" | "stopOf"
>;

/** The kinds whose version is an epoch their own claim raises by one. */
const CLAIMED: ReadonlySet<WakeRefusalKind> = new Set([
  WakeRefusalKind.Root,
  WakeRefusalKind.Ending,
  WakeRefusalKind.Erasure,
]);

/** How many refusals an instance remembers having warned of. */
const WARNED = 1000;

class Refuser implements WakeRefuser {
  readonly #warned = new Set<string>();

  constructor(
    private readonly leases: RefusalStore,
    private readonly own: OwnBuild | undefined,
    private readonly log: FrameworkLog,
  ) {}

  async seen(row: WakeRow): Promise<string | undefined> {
    try {
      return await this.leases.wakeVersionOf?.(row);
    } catch (error) {
      this.#lost(row, error);
      return undefined;
    }
  }

  async leftByBuild(
    row: RefusedRow,
    version: string | undefined,
    reason: WakeRefusalReason,
  ): Promise<void> {
    const build = this.own?.ref;
    // an instance with no build cannot say whose pool is not to be woken: the work stays demand
    if (build === undefined) return;
    await this.#refuse(row, { version, reason, wait: REFUSED_BY_BUILD, build });
  }

  async blockedHere(row: RefusedRow): Promise<void> {
    const build = this.own?.ref;
    if (build !== undefined) await this.#tried(row, WakeRefusalReason.Blocked, { build });
  }

  failed(row: RefusedRow, reason: WakeRefusalReason, wait?: RefusalWait): Promise<void> {
    return this.#tried(row, reason, { wait });
  }

  async #tried(
    row: RefusedRow,
    reason: WakeRefusalReason,
    of: { readonly build?: BuildRef; readonly wait?: RefusalWait | undefined },
  ): Promise<void> {
    const version = await this.seen(row);
    // the attempt's own claim raised the epoch by one: the refusal of the epoch before goes on
    const versionBefore =
      CLAIMED.has(row.kind) &&
      // Stryker disable next-line ConditionalExpression: #refuse guarantees version is defined when CLAIMED.has(row.kind)
      version !== undefined
        ? String(Number(version) - 1)
        : undefined;
    const wait =
      of.wait ?? (row.kind === WakeRefusalKind.Erasure ? REFUSED_ERASURE : REFUSED_BY_FAILURE);
    await this.#refuse(row, { version, versionBefore, reason, wait, build: of.build });
  }

  async attempted<T>(
    tree: ExecutionTree,
    attempt: RootAttempt,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (isHandedOver(error) || attempt.signal?.aborted === true) throw error;
      const { tenantId, rootExecutionId } = tree;
      const kind = await this.#kindOf(tree, attempt);
      const row = { kind, tenantId, rowId: rootExecutionId, rootExecutionId };
      if (!(error instanceof ExecutionError.IncompatibleResume)) {
        await this.failed(row, WakeRefusalReason.Failed);
        throw error;
      }
      // the verdict is of the checkpoint it read: decided again after the version, so that it is of that version
      const version = await this.seen(row);
      try {
        return await work();
      } catch (again) {
        if (again instanceof ExecutionError.IncompatibleResume)
          await this.leftByBuild(row, version, WakeRefusalReason.Incompatible);
        throw again;
      }
    }
  }

  /** Which work of the root failed: its end, when it ended or was told to. Unreadable marks say its work, which hides less. */
  async #kindOf(tree: ExecutionTree, { isEnded }: RootAttempt): Promise<WakeRefusalKind> {
    if (isEnded === true) return WakeRefusalKind.Ending;
    try {
      const isEnding =
        (await this.leases.isCancelRequested(tree)) ||
        (await this.leases.stopOf(tree)) !== undefined;
      return isEnding ? WakeRefusalKind.Ending : WakeRefusalKind.Root;
    } catch {
      return WakeRefusalKind.Root;
    }
  }

  async #refuse(
    row: RefusedRow,
    refusal: {
      readonly version: string | undefined;
      readonly versionBefore?: string | undefined;
      readonly reason: WakeRefusalReason;
      readonly wait: RefusalWait;
      readonly build?: BuildRef | undefined;
    },
  ): Promise<void> {
    const { version, build, ...rest } = refusal;
    if (version === undefined) return;
    const { kind, tenantId, rowId, rootExecutionId } = row;
    const application = this.own?.application ?? "";
    try {
      const isKept = await this.leases.refuseWake?.({
        ...{ kind, tenantId, rowId, rootExecutionId, application, version },
        ...rest,
        ...(build === undefined
          ? {}
          : { build: { buildId: build.buildId, buildSequence: build.buildSequence } }),
      });
      if (isKept === true) this.#warn(row, refusal.reason);
    } catch (error) {
      this.#lost(row, error);
    }
  }

  /** Said once for each piece of work: from then on the gauge counts it. */
  #warn(row: RefusedRow, reason: WakeRefusalReason): void {
    const { kind, tenantId, rowId, rootExecutionId } = row;
    const key = [kind, tenantId, rowId, reason].join("\u0000");
    if (this.#warned.has(key)) return;
    if (this.#warned.size >= WARNED) this.#warned.clear();
    this.#warned.add(key);
    this.log.warn(
      "wake.work-refused",
      `work waits that wakes no worker of this build for now (${kind}, ${reason}): it is tried again later, and by any other build at once`,
      {
        tenantId,
        ...(rootExecutionId === "" ? {} : { executionId: rootExecutionId }),
        attributes: { kind, reason },
      },
    );
  }

  #lost(row: WakeRow, error: unknown): void {
    this.log.warn(
      "wake.refusal-lost",
      `refused work stays demand, for its refusal could not be kept (${row.kind}): ${String(error)}`,
      { tenantId: row.tenantId },
    );
  }
}

export const wakeRefuserOf = (
  leases: RefusalStore,
  own: OwnBuild | undefined,
  log: FrameworkLog,
): WakeRefuser => new Refuser(leases, own, log);
