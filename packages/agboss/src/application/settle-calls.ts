import type { BuiltApp } from "../app/create-app.js";
import type { SettleCommands } from "../app/settle-types.js";
import type { TenantContextBranded } from "../app/tenant-args.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { SettleOutboundCallRequest } from "../app/settle-types.js";
import { errorRecordOf } from "../core/error-record.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call.repository.js";
import type { InstanceSurface } from "./compose-app.js";
import { holdSurfaceOf } from "./held-calls.js";
import { workflowMaskOf } from "./pause-masks.js";

/**
 * The execution held for the call goes on (#1843), when nothing else holds it. The settlement stands whatever becomes of
 * this: the look at the held executions of a live worker lifts what is left here.
 */
async function goesOn(
  surface: InstanceSurface,
  call: OutboundCallRecord,
  { actor, outcome }: SettleOutboundCallRequest,
): Promise<void> {
  const { tenantId, rootExecutionId, idempotencyKey } = call;
  try {
    const { liftedOnceSettled } = await lazyLoad(import("../app/hold-of-calls.js"));
    await liftedOnceSettled(
      holdSurfaceOf(surface),
      { tenantId, rootExecutionId },
      { actor, operatorReason: `outbound call ${idempotencyKey} settled as ${outcome}` },
    );
  } catch (error) {
    surface.log.warn(
      "hold.lift-owed",
      `outbound call ${idempotencyKey} is settled, but the execution held for it could not be lifted now (${errorRecordOf(error).code}): a live worker's look at the held executions lifts it, or agboss holds lift`,
      { executionId: rootExecutionId, tenantId },
    );
  }
}

/** `app.settleOutboundCall` of an instance (#1843): over its stores, each call masked by its own workflow's policies. */
export const settleCallsOf = (
  surface: InstanceSurface,
  workflows: readonly BuiltApp[],
): SettleCommands<TenantContextBranded<false>> => ({
  settleOutboundCall: async (request) => {
    const { settleOutboundCallIn } = await lazyLoad(import("../app/settle-outbound-call.js"));
    const settled = await settleOutboundCallIn(
      {
        outboundCalls: surface.outboundCalls,
        auditLog: surface.auditLog,
        costLedger: surface.costLedger,
        clock: surface.clock,
        log: surface.log,
        keyring: surface.actorKeyring,
        instanceId: surface.instanceId,
        maskOf: workflowMaskOf(workflows),
      },
      request,
    );
    await goesOn(surface, settled, request);
    return settled;
  },
});
