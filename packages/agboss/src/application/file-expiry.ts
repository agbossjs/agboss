import { ComponentKind } from "../flow/runtime/records.js";
import type { Class } from "../components/injection.js";
import { withChildWorkflows } from "../flow/analyse/child-workflow.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import type { ComponentOptions } from "../components/component-options.js";
import { ttlMillisOf } from "../files/file-ttl.js";
import { minutes, type Milliseconds } from "../units/index.js";
import type { Clock } from "../infrastructure/clock.js";
import type { Expiry } from "../infrastructure/expiry.js";
import type { FileOwner, FileRepository } from "../infrastructure/file.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { UnreadableRecords } from "../infrastructure/unreadable-records.js";
import { FileGoneLook, GONE_OWNERS_EVERY, MAX_GONE_ASKS_PER_PASS } from "./file-gone-look.js";

export { GONE_OWNERS_EVERY, MAX_GONE_ASKS_PER_PASS };

/**
 * Per workflow with a finite `@FilePolicy.ttl` (a workflow with no policy: the built-in 24 hours):
 * the moment before which an owner must have completed for its files to be up (#1316).
 */
export function fileCutoffsOf(
  workflows: readonly Class[],
  now: Date,
  options: ComponentOptions,
): ReadonlyMap<string, Date> {
  const cutoffs = new Map<string, Date>();
  for (const workflow of withChildWorkflows(workflows)) {
    const declaration = declarationOf(workflow);
    if (declaration?.kind !== ComponentKind.Workflow) continue;
    const ttl = ttlMillisOf(options.workflowFileLimits(workflow).ttl);
    if (Number.isFinite(ttl)) cutoffs.set(declaration.options.name, new Date(now.getTime() - ttl));
  }
  return cutoffs;
}

/**
 * A file whose owner has no execution or task after this was kept for one that never came to be: an
 * orphan. Beyond the lease and an admission's fetch; younger, its execution may still be starting.
 */
export const ORPHAN_AFTER = minutes(30);

/**
 * The sweep of the files (#1316): of the executions that ended, the files whose `ttl` is up — a
 * file of one that is running or paused is never removed. The retention is the policy's, so the
 * cutoff the sweep hands over is ignored: the store gets `now` and each workflow's own.
 */
export const fileExpiryOf = (sources: {
  readonly files: FileRepository;
  readonly clock: Pick<Clock, "now">;
  readonly workflows: readonly Class[];
  /** The options of the components under the selected profiles: each workflow's effective file policy. */
  readonly options: ComponentOptions;
  /** Whether an owner has an execution or an A2A task: what keeps its files from the orphan sweep. */
  readonly isLive: (owner: FileOwner) => Promise<boolean>;
  /** Whether an owner's tree was erased or collected: its completion mark keeps no file then. Asked every `GONE_OWNERS_EVERY`. */
  readonly isGone?: ((owner: FileOwner) => Promise<boolean>) | undefined;
  /** The longest a file that cannot be read is left alone (`executionLimits.maxErasureRetryPause`, #1400). */
  readonly maxRetryPause?: Milliseconds | undefined;
  /** Where a failed `isGone` check is warned about, once per pass. */
  readonly log?: FrameworkLog | undefined;
  /** Optional per-round salt generator (defaults to random bytes). */
  readonly salt?: (() => string) | undefined;
}): Expiry => {
  const goneLook = new FileGoneLook(sources.isGone, sources.clock, sources.log, {
    salt: sources.salt,
  });
  const remove = async (): Promise<number> => {
    const now = sources.clock.now();
    const { maxRetryPause } = sources;
    const pauses = maxRetryPause === undefined ? {} : { maxRetryPause };
    // a file that cannot be read fails either sweep at its end, and keeps the other from nothing (#1400)
    const unreadable = new UnreadableRecords();
    const expired = await unreadable.past(() =>
      sources.files.deleteExpired({
        now,
        cutoffsByWorkflow: fileCutoffsOf(sources.workflows, now, sources.options),
        ...pauses,
      }),
    );
    // a file whose owner never came to be (a crashed upload, an attempt that ran no tree)
    const gone = goneLook.begin(now);
    let orphanSucceeded = false;
    const orphans = await unreadable.past(async () => {
      try {
        const removed = await sources.files.deleteOrphans({
          createdBefore: new Date(now.getTime() - ORPHAN_AFTER),
          isLive: sources.isLive,
          ...(gone === undefined ? {} : { isGone: gone.isGone }),
          ...pauses,
        });
        orphanSucceeded = true;
        return removed;
      } finally {
        gone?.end(orphanSucceeded, now);
      }
    });
    unreadable.check();
    // Stryker disable next-line OptionalChaining: equivalent: unreadable.check() throws if either sweep failed
    const expiredCount = expired?.value ?? 0;
    // Stryker disable next-line OptionalChaining: equivalent: unreadable.check() throws if either sweep failed
    const orphanCount = orphans?.value ?? 0;
    return expiredCount + orphanCount;
  };
  return { what: "the files of ended executions", remove, retention: 0 };
};
