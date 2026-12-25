import type { BudgetMeter } from "../../budgets/execution-budgets.js";
import { fileRuntimeOf, type AnswerFileReading } from "../../files/file-runtime.js";
import type { AgentDefinition, AgentLoopDeps } from "../../graph/agent-loop/deps.js";
import { toolInlineFilesOf } from "../../files/inline-offload.js";
import { snapshotGuardOf } from "../../run/snapshot-guard.js";
import { currentFrame } from "../context/frame.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call-status.js";
import type { GraphDeps } from "../../graph/deps.js";

/**
 * What an agent's loop takes of the workflow's policies: the PII policies at its model (#120), its
 * input guardrails (#120), its tool interceptors per tool (#384) and the files its model reads (#899).
 */
export const loopPoliciesOf = (
  deps: GraphDeps<string>,
  agent: string,
  definition: AgentDefinition,
): Pick<
  AgentLoopDeps,
  | "pii"
  | "guardrails"
  | "interceptors"
  | "fileRuntime"
  | "inlineFiles"
  | "log"
  | "snapshotGuard"
  | "reminderTokens"
  | "steering"
  | "isCallNotExecuted"
> => ({
  reminderTokens: deps.reminderTokens,
  ...(deps.steering === undefined ? {} : { steering: deps.steering }),
  ...(deps.compensation?.outboundCalls === undefined
    ? {}
    : {
        isCallNotExecuted: async (callId: string) => {
          const tenantId = currentFrame()?.execution.tenant.tenantId;
          const calls = deps.compensation?.outboundCalls;
          if (tenantId === undefined || calls === undefined) return false;
          try {
            const found = await calls.findByTenantIdAndIdempotencyKey(tenantId, callId);
            return found?.status === OutboundCallStatus.Failed;
          } catch {
            return false;
          }
        },
      }),
  snapshotGuard: snapshotGuardOf(deps.build, `${deps.config.name}/agent:${agent}`),
  fileRuntime: fileRuntimeOf(deps, definition),
  inlineFiles: toolInlineFilesOf(deps),
  log: deps.log,
  ...(deps.pii === undefined ? {} : { pii: deps.pii.policiesOf(agent) }),
  guardrails: deps.guardrails?.inputOf(agent) ?? [],
  ...(deps.toolInterceptors === undefined
    ? {}
    : { interceptors: deps.toolInterceptors.ofAgent(agent) }),
});

/** What the files of an agent's answer are read with, for its output guardrails (#899 §8). */
export const answerReadingOf = (
  deps: GraphDeps<string>,
  agent: AgentDefinition,
  run: { readonly budgets: BudgetMeter },
): AnswerFileReading => ({ runtime: fileRuntimeOf(deps, agent), budgets: run.budgets });
