import { AGBossError } from "../core/errors.js";
import type { Clock } from "../infrastructure/clock.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import type { UnknownEffectsAt } from "../flow/runtime/compensation/unknown-effects.js";
import { HoldReason, type HeldTree } from "../infrastructure/execution-hold.js";
import type { CostLedgerRepository } from "../infrastructure/cost-ledger.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { OutboundCallRepository } from "../infrastructure/outbound-call.repository.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { heldDetailOf, isOfTakeovers } from "./takeover-streak.js";
import { type HeldExecution, type HeldSelection, type ListHeldQuery } from "./hold-types.js";
import { heldEffectsOf } from "./held-effects.js";
import { onLiftOf } from "./on-lift.js";
import type { Page } from "./page.js";
import { openRootsOf } from "./thread-roots.js";

/**
 * The commands over the executions the framework holds (#1458, ADR-0040): `app.listHeld`, `app.liftHold` and
 * `app.cancelHeld`. They work on the stores (the lease store's fence rows, the pause store, the records), not on
 * a running tree: a lift clears the hold slot only, and the tree's own holder — the recovery sweep, the
 * answered-pause wake — continues it from the step it was held at, once. Crash-safe: a lift first latches
 * `lift_at` on the tree's hold row (a retry reuses it), shifts every open pause's deadlines once per hold epoch,
 * marks the pauses that had closed unanswered when an operator lifts, and only then clears the hold — a lift that died anywhere is finished by calling it again.
 */

/** The build that lifts: its rank, and the rank of the build that took an execution last (#1465). */
export interface LiftBuild {
  readonly rank: () => Promise<number>;
  readonly latestRank: (tenantId: string, rootExecutionId: string) => Promise<number | undefined>;
}

/** What the commands read and write. */
export interface HoldSurface {
  /** The instance's build: a hold raised because no build could continue an execution is lifted only by a build that can take it (ADR-0043). */
  readonly build?: LiftBuild | undefined;
  readonly leases: Pick<
    ExecutionLeaseRepository,
    "listFrameworkHolds" | "latchHoldLift" | "clearFrameworkHold" | "pauseOf"
  >;
  readonly pauses: Pick<
    PausedExecutionRepository,
    "findAllByTenantIdAndRootExecutionId" | "shiftForHoldByTenantIdAndPauseId"
  >;
  /** The trees' keys: an operator's lift marks the pauses that had closed unanswered (#1571) and begins the counts of the takeovers anew (#1878); a tree's unknown effects are named there (#1850). */
  readonly trees: UnknownEffectsAt["trees"];
  /** The outbound calls: which of the calls a tree is held for are still of unknown outcome (#1843); none: all of them. */
  readonly calls?:
    | (Pick<OutboundCallRepository, "findByTenantIdAndIdempotencyKey"> &
        Partial<Pick<OutboundCallRepository, "findAllByTenantIdAndRootExecutionId">>)
    | undefined;
  /** Optional cost ledger and log: books any unbooked completed call prices before lifting a settled hold (#1843). */
  readonly costLedger?: Pick<CostLedgerRepository, "saveAll"> | undefined;
  readonly log?: FrameworkLog | undefined;
  readonly records: Pick<
    ExecutionRecordRepository,
    "findByTenantIdAndRunId" | "findOpenRootsByThread"
  >;
  readonly clock: Pick<Clock, "now">;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

/** A lift refused: the build lifting could not take what it lifts. */
export class HoldLiftRefused extends AGBossError {
  static override readonly code: string = "hold.lift-refused";
}

/** Why a call is refused: the call's own words, no value of a run. */
class HeldArgumentError extends AGBossError {
  static override readonly code: string = "hold.invalid-argument";
}

/** The limit a call asks for: 1 to 1000, default 100. */
export function limitOf(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT) return limit;
  throw new HeldArgumentError(`limit is a whole number from 1 to ${String(MAX_LIMIT)}`);
}

/** A held tree as a caller sees it, its thread read from the root's record. */
export async function shownOf(surface: HoldSurface, held: HeldTree): Promise<HeldExecution> {
  const record = await surface.records.findByTenantIdAndRunId(held.tenantId, held.rootExecutionId);
  const { hold } = held;
  const unknownEffects = await heldEffectsOf(surface, held);
  const { tenantId, rootExecutionId } = held;
  const detail = isOfTakeovers(hold.reason)
    ? await heldDetailOf(surface.trees, { tenantId, rootExecutionId })
    : undefined;
  return {
    executionId: held.rootExecutionId,
    tenantId: held.tenantId,
    ...(record === undefined ? {} : { threadId: record.threadId }),
    reason: hold.reason,
    ...(detail === undefined ? {} : { detail }),
    ...(hold.recordedReason === undefined ? {} : { recordedReason: hold.recordedReason }),
    ...(hold.heldByBuildId === undefined ? {} : { heldByBuildId: hold.heldByBuildId }),
    ...(unknownEffects.length === 0 ? {} : { unknownEffects }),
    ...(hold.reason === HoldReason.EffectOutcomeUnknown
      ? { onLift: await onLiftOf(surface, held) }
      : {}),
    heldAt: new Date(hold.heldAt),
    ...(hold.liftAt === null ? {} : { liftAt: new Date(hold.liftAt) }),
    holdEpoch: hold.holdEpoch,
  };
}

/** The held tree of one root, by `pauseOf`; none when it is not held. */
async function heldOf(
  surface: HoldSurface,
  tenantId: string,
  rootExecutionId: string,
): Promise<HeldTree | undefined> {
  const { hold } = await surface.leases.pauseOf({ tenantId, rootExecutionId });
  return hold === undefined ? undefined : { tenantId, rootExecutionId, hold };
}

/** The held trees one thread has: its roots that are not over (a held one never is) and are held. */
async function heldOfThread(
  surface: HoldSurface,
  tenantId: string,
  threadId: string,
): Promise<readonly HeldTree[]> {
  const open = await openRootsOf(surface.records, { tenantId, threadId });
  const roots = [...new Set(open.map(({ runId }) => runId))];
  const found = await Promise.all(roots.map((root) => heldOf(surface, tenantId, root)));
  return found.flatMap((one) => (one === undefined ? [] : [one]));
}

/** The tenant a call names, else the default's; `allTenants` names none. */
const tenantOf = (
  selection: HeldSelection & { readonly tenantId?: string; readonly allTenants?: true },
) => (selection.allTenants === true ? undefined : (selection.tenantId ?? "default"));

/** Whether a held tree is what every given field of the selection names: a filter next to an id narrows it. */
const matchesOf =
  ({ executionId, reason, heldByBuildId }: ListHeldQuery) =>
  ({ rootExecutionId, hold }: HeldTree): boolean =>
    (executionId === undefined || rootExecutionId === executionId) &&
    (reason === undefined || hold.reason === reason) &&
    (heldByBuildId === undefined || hold.heldByBuildId === heldByBuildId);

/** The held trees of the one thread or the one execution a selection names in a tenant; `undefined` when it names neither. */
async function namedTrees(
  surface: HoldSurface,
  selection: ListHeldQuery,
  tenantId: string,
): Promise<readonly HeldTree[] | undefined> {
  if (selection.threadId !== undefined) return heldOfThread(surface, tenantId, selection.threadId);
  if (selection.executionId === undefined) return undefined;
  const one = await heldOf(surface, tenantId, selection.executionId);
  return one === undefined ? [] : [one];
}

/** One page of the held trees the selection matches. */
export async function selectedPage(
  surface: HoldSurface,
  selection: ListHeldQuery & { readonly tenantId?: string; readonly allTenants?: true },
  limit: number,
): Promise<{ readonly trees: readonly HeldTree[]; readonly next?: string | undefined }> {
  const tenantId = tenantOf(selection);
  const matches = matchesOf(selection);
  const named = tenantId === undefined ? undefined : await namedTrees(surface, selection, tenantId);
  if (named !== undefined) return { trees: named.filter(matches) };
  // a selection by thread needs the tenant its records are in; one by execution is a filter of the listing
  if (selection.threadId !== undefined)
    throw new HeldArgumentError("a thread is selected within one tenant, not with allTenants");
  const page = await surface.leases.listFrameworkHolds({
    limit,
    after: selection.cursor,
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(selection.reason === undefined ? {} : { reason: selection.reason }),
    ...(selection.heldByBuildId === undefined ? {} : { heldByBuildId: selection.heldByBuildId }),
  });
  return { trees: page.items.filter(matches), next: page.next };
}

/** `app.listHeld`: the held executions a page at a time, by reason and build. */
export async function listHeldIn(
  surface: HoldSurface,
  query: ListHeldQuery & { readonly tenantId?: string; readonly allTenants?: true } = {},
): Promise<Page<HeldExecution>> {
  const limit = limitOf(query.limit);
  const { trees, next } = await selectedPage(surface, query, limit);
  const items = await Promise.all(trees.map((tree) => shownOf(surface, tree)));
  return { items, ...(next === undefined ? {} : { nextCursor: next }) };
}
