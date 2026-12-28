import type { OwnBuild } from "../app/own-build.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease-contract.js";
import { mayClaim, type ChildClaimEligibility } from "../infrastructure/child-claim.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import {
  claimCodecsOf,
  isCodecBlocked,
  isQueuedBefore,
  mayClaimRoot,
  type RootClaimCodecs,
  type RootClaimEligibility,
} from "../infrastructure/root-claim.js";
import {
  WakeRefusalKind,
  WakeRefusalReason,
  type WaitingKind,
  type WaitingRow,
} from "../infrastructure/wake-refusals.js";
import { minutes, seconds, type Milliseconds } from "../units/index.js";
import type { ChildClaims } from "../app/remote/child-eligibility.js";
import type { TimerLook } from "./pause-timers.js";
import type { WakeRefuser } from "./wake-refuser.js";

/**
 * The look at the rows no claim of this worker takes (#786): a queued root or child this build may not run, a notice to a listener
 * nobody lists. A claim passes them over in silence, so they are refused here, and the pool of this build is not kept awake
 * for them. A refused row is listed no more until its next attempt, so the look of a quiet application reads three empty pages.
 */

const LOOK_EVERY: Milliseconds = seconds(30);
const SWEEP_EVERY: Milliseconds = minutes(10);
const PAGE = 100;

/** What the look reads and does. */
export interface WaitingSources {
  readonly infrastructure: Pick<
    Infrastructure,
    "rootQueue" | "childQueue" | "clock" | "payloadCodec"
  >;
  readonly leases: Pick<ExecutionLeaseRepository, "findWaitingRows" | "sweepWakeRefusals">;
  readonly own: OwnBuild;
  /** What the instance's experiments make of its claims (#1665): the look says of a row what the claim would. */
  readonly claims: ChildClaims;
  readonly refuser: WakeRefuser;
  /** The names of this instance's workflows. */
  readonly workflows: ReadonlySet<string>;
  /** This instance's receivers: every `channel:<name>` and `listener:<name>`. */
  readonly recipients: () => readonly string[];
  readonly signal: AbortSignal;
}

/** Why this worker does not take the row; `undefined`: it does, or somebody has. */
type Verdict = (row: WaitingRow) => Promise<WakeRefusalReason | undefined>;

/** Whether `root` waits behind `head` on their thread. */
const isBehind = (root: QueuedRootExecution, head: QueuedRootExecution): boolean =>
  head.tenantId === root.tenantId && head.threadId === root.threadId && isQueuedBefore(head, root);

/** What this build may claim of each queue. */
interface Claims {
  readonly root?: (() => Promise<RootClaimEligibility>) | undefined;
  readonly child?: (() => Promise<ChildClaimEligibility>) | undefined;
}

class WaitingLook {
  #lookAt = Number.NEGATIVE_INFINITY;
  #sweepAt = Number.NEGATIVE_INFINITY;
  #claims: Claims | undefined;

  constructor(private readonly sources: WaitingSources) {}

  async run(): Promise<void> {
    const { infrastructure, own, leases } = this.sources;
    const now = infrastructure.clock.now().getTime();
    if (own.ref === undefined || now < this.#lookAt) return;
    this.#lookAt = now + LOOK_EVERY;
    if (now >= this.#sweepAt) {
      this.#sweepAt = now + SWEEP_EVERY;
      await leases.sweepWakeRefusals?.();
    }
    const claims = await this.#eligibility(own);
    // Stryker disable next-line OptionalChaining: run() only calls #eligibility with a defined OwnBuild, so rootEligibilityOf always returns a function
    await this.#left(WakeRefusalKind.QueuedRoot, await this.#ofRoot(await claims.root?.()));
    // Stryker disable next-line OptionalChaining: run() only calls #eligibility with a defined OwnBuild, so eligibilityOf always returns a function
    await this.#left(WakeRefusalKind.QueuedChild, this.#ofChild(await claims.child?.()));
    await this.#left(WakeRefusalKind.Notice, this.#ofNotice());
  }

  async #eligibility(own: OwnBuild): Promise<Claims> {
    if (this.#claims !== undefined) return this.#claims;
    const { claims } = this.sources;
    const [roots, children] = await Promise.all([
      lazyLoad(import("../app/remote/root-eligibility.js")),
      lazyLoad(import("../app/remote/child-eligibility.js")),
    ]);
    return (this.#claims = {
      root: roots.rootEligibilityOf(own, claims),
      child: children.eligibilityOf(own, claims),
    });
  }

  /** Refuses each waiting row of `kind` that `verdictOf` names a reason for. */
  async #left(kind: WaitingKind, verdictOf: Verdict): Promise<void> {
    const { leases, own, signal, workflows } = this.sources;
    // the notices of another application on the store are its own workers' to deliver
    // Stryker disable next-line OptionalChaining: equivalent; run() returns when own.ref is undefined
    const query = { primaryBuildId: own.ref?.buildId, workflows: [...workflows] };
    let after: string | undefined;
    do {
      const page = await leases.findWaitingRows?.(kind, { query, limit: PAGE, after });
      for (const row of page?.items ?? []) {
        if (signal.aborted) return;
        const reason = await verdictOf(row);
        if (reason !== undefined) await this.#refuse(row, reason);
      }
      after = page?.next;
    } while (after !== undefined);
  }

  /** Refused for this build alone: another may take it at once, and so may another application on the store. */
  async #refuse(row: WaitingRow, reason: WakeRefusalReason): Promise<void> {
    const { refuser } = this.sources;
    if (reason === WakeRefusalReason.Blocked) await refuser.blockedHere(row);
    else await refuser.leftByBuild(row, row.version, reason);
  }

  async #ofRoot(eligibility: RootClaimEligibility | undefined): Promise<Verdict> {
    const { rootQueue, payloadCodec, clock } = this.sources.infrastructure;
    const codecs = claimCodecsOf(payloadCodec, clock);
    const unread = await this.#unreadHeads(codecs);
    return async ({ tenantId, rowId }) => {
      const root = await rootQueue.findByTenantIdAndExecutionId(tenantId, rowId);
      if (root?.status !== ExecutionRecordStatus.Queued) return undefined;
      if (!this.sources.workflows.has(root.workflow)) return WakeRefusalReason.Unknown;
      if (!mayClaimRoot(root, eligibility)) return WakeRefusalReason.Incompatible;
      const isLeft = isCodecBlocked(root, codecs) || unread.some((head) => isBehind(root, head));
      return isLeft ? WakeRefusalReason.Blocked : undefined;
    };
  }

  /** The oldest roots whose payload this instance has no codec for: the claim passes over the later ones of their threads too. */
  async #unreadHeads(codecs: RootClaimCodecs | undefined): Promise<readonly QueuedRootExecution[]> {
    const { rootQueue } = this.sources.infrastructure;
    // Stryker disable next-line ArrayDeclaration: equivalent: unread.some(isBehind) returns false for a stray string
    if (codecs === undefined) return [];
    // Stryker disable next-line ArrayDeclaration: equivalent: unread.some(isBehind) returns false for a stray string
    return (await rootQueue.codecBlocked?.(codecs, PAGE))?.rows ?? [];
  }

  #ofChild(eligibility: ChildClaimEligibility | undefined): Verdict {
    const { childQueue } = this.sources.infrastructure;
    return async ({ tenantId, rowId }) => {
      const child = await childQueue.findByTenantIdAndExecutionId(tenantId, rowId);
      if (child?.status !== ExecutionRecordStatus.Queued) return undefined;
      return mayClaim(child, eligibility) ? undefined : WakeRefusalReason.Incompatible;
    };
  }

  #ofNotice(): Verdict {
    const known = this.sources.recipients().map((recipient) => `:${recipient}`);
    return ({ rowId }) =>
      Promise.resolve(
        known.some((recipient) => rowId.endsWith(recipient))
          ? undefined
          : WakeRefusalReason.Unknown,
      );
  }
}

/** The look as a look of the pause timers. */
export const waitingLookOf = (sources: WaitingSources): TimerLook => {
  const look = new WaitingLook(sources);
  return { name: "waiting", run: () => look.run() };
};
