import type { BuiltApp } from "../app/create-app.js";
import type { SettleCommands } from "../app/settle-types.js";
import type { TenantContextBranded } from "../app/tenant-args.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { InstanceSurface } from "./compose-app.js";
import { workflowMaskOf } from "./pause-masks.js";

/** `app.settleOutboundCall` of an instance (#1843): over its stores, each call masked by its own workflow's policies. */
export const settleCallsOf = (
  surface: InstanceSurface,
  workflows: readonly BuiltApp[],
): SettleCommands<TenantContextBranded<false>> => ({
  settleOutboundCall: async (request) => {
    const { settleOutboundCallIn } = await lazyLoad(import("../app/settle-outbound-call.js"));
    return settleOutboundCallIn(
      {
        outboundCalls: surface.outboundCalls,
        auditLog: surface.auditLog,
        clock: surface.clock,
        log: surface.log,
        keyring: surface.actorKeyring,
        instanceId: surface.instanceId,
        maskOf: workflowMaskOf(workflows),
      },
      request,
    );
  },
});
