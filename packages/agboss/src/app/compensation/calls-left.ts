import type { FrameLease } from "../../flow/context/frame.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import type { OutboundCallRecord } from "../../infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call-status.js";
import type { AppDeps } from "../app-deps.js";

/**
 * The calls a cancelled tree leaves of unknown outcome (#1843): no undo depends on them, so the tree ends — told in the log
 * and in the audit log, for nobody else will: the calls stay in `app.pendingOutboundCallsOf` until somebody settles them.
 */
export async function toldCallsLeft(
  { compensation, log }: Pick<AppDeps, "compensation" | "log">,
  tree: ExecutionTree,
  lease: Pick<FrameLease, "recordCallLeft">,
): Promise<void> {
  const { tenantId, rootExecutionId } = tree;
  const subject = { executionId: rootExecutionId, tenantId };
  let calls: readonly OutboundCallRecord[];
  try {
    const found = await compensation?.outboundCalls?.findAllByTenantIdAndRootExecutionId(
      tenantId,
      rootExecutionId,
    );
    // Stryker disable next-line ArrayDeclaration: equivalent: a stray string has no status === Pending and is filtered out below
    calls = found ?? [];
  } catch (error) {
    // the cancel is not kept for a warning: the calls stay listed, and each is told of once it waited too long
    const text = `whether cancelled execution ${rootExecutionId} left calls of unknown outcome could not be read: ${String(error)}`;
    log.warn("execution.unknown-calls-unread", text, subject);
    return;
  }
  const left = calls.filter(({ status }) => status === OutboundCallStatus.Pending);
  if (left.length === 0) return;
  for (const call of left) lease.recordCallLeft?.(call);
  const named = left.map(
    ({ name, target, step, idempotencyKey }) =>
      `${name} to ${target} by ${step.nodeId} (${idempotencyKey})`,
  );
  log.warn(
    "execution.cancelled-with-unknown-calls",
    `execution ${rootExecutionId} ended as cancelled, and nobody knows whether these calls of it were carried out: ${named.join(", ")}. Nothing undoes them. Ask the other system, then settle each (app.settleOutboundCall, agboss executions settle-outbound <id>)`,
    subject,
  );
}
