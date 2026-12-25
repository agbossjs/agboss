import { systemClock } from "../infrastructure/clock.js";
import {
  ExecutionAuditEventKind,
  type ExecutionAuditLogRepository,
  type ExecutionForkedRecord,
} from "../infrastructure/execution-audit-log.repository.js";
import { auditActorOf, type ActorKeyring } from "../infrastructure/actor-keys.js";
import { NO_OBSERVABILITY_MASK } from "../pii/observability-mask.js";
import { outsideDryRun } from "./dry-run-scope.js";
import type { ResolvedForkSource } from "./fork-source.js";
import type { ForkExecutionRequest, ForkVisit } from "./fork-types.js";

/** Where the row is kept, and the key its pseudonym is made with. */
interface AuditSources {
  readonly auditLog: ExecutionAuditLogRepository;
  readonly actorKeyring?: ActorKeyring | undefined;
}

/** A fork as its audit row names it. */
interface AuditedFork {
  readonly request: Pick<ForkExecutionRequest, "dryRun" | "actor" | "anyOwner">;
  /** The new execution. */
  readonly executionId: string;
  readonly target: ForkVisit;
}

/**
 * The audit row of a live fork (#1621), and of any fork an operator makes whatever the thread's owner is, on the tree it was
 * made from. Unlike the other rows it is no account of what happened but a condition: a store that does not keep it fails the
 * fork, before its first step. No erasure reaches the log, so the row holds the actor's pseudonym; the name itself is on the
 * fork's own status history (`ForkRun.startContext`), which a dry run does not keep.
 */
export async function recordFork(
  { auditLog, actorKeyring }: AuditSources,
  { record, workflow }: ResolvedForkSource,
  { request, executionId, target }: AuditedFork,
): Promise<void> {
  const isLive = request.dryRun === false;
  if (!isLive && request.anyOwner !== true) return;
  const { deps } = workflow;
  const mask = deps.pii?.observability ?? NO_OBSERVABILITY_MASK;
  const actor = auditActorOf(actorKeyring, record.tenantId, request.actor);
  const row: ExecutionForkedRecord = {
    kind: ExecutionAuditEventKind.Forked,
    occurredAt: (deps.clock ?? systemClock).now().toISOString(),
    tenantId: record.tenantId,
    rootExecutionId: record.executionId,
    executionId: record.executionId,
    forkExecutionId: executionId,
    mode: isLive ? "live" : "dry-run",
    forkedFromStep: { nodeId: target.nodeId, visitNumber: target.visitNumber },
    ...(actor === undefined ? {} : { actor }),
  };
  // the mask keeps a row's shape: every string masked, as in the log's other rows
  const masked = (await mask.value(row)) as ExecutionForkedRecord;
  // the row of an operator's dry run is kept: a dry run's own stores go with it
  await outsideDryRun(() => auditLog.save(masked));
}
