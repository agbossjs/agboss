import type { BuiltApp } from "../app/create-app.js";
import type { Class } from "../components/injection.js";
import { arbiterOf, type ArbiterAnswerOf } from "../flow/decorators/arbiter.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { standaloneCallFrameOf } from "../flow/context/call-frame.js";
import { runInFrame } from "../flow/context/frame.js";
import type { TenantContext } from "../flow/context/tenant-context.js";
import { judgeAnswer } from "../flow/runtime/launch/arbiters.js";
import { workflowIdentityOf } from "../flow/runtime/workflow-keys.js";
import { CostReport, type UsageRecord } from "../finops/usage.js";
import { TestSetupError } from "./errors.js";
import { nodeNameOf } from "./failure-facts.js";
import type { UnitRun } from "./units/unit-types.js";

/** One arbiter of the app on one answer: whether the answer counts, as a launch's arbiter judges it (#862). */
export interface ArbiterSlice {
  judge<TTarget extends Class>(
    target: TTarget,
    answer: ArbiterAnswerOf<TTarget>,
    tenant: TenantContext,
  ): Promise<UnitRun<boolean>>;
}

/** Whether a launch of this workflow is arbitrated by the class. */
export const isArbiterOf = (built: BuiltApp, arbiter: Class): boolean =>
  built.deps.graph.launches.some((launch) => launch.launch.arbitratedBy === arbiter);

/**
 * The arbiter as the container created it (its `deps`, its model provider), run in the frame of a call
 * of its own — the same `judgeAnswer` a launch uses; an arbiter that throws or whose model does not
 * answer is a `StepError.Arbiter`, never a rejection.
 */
export function arbiterSlice(built: BuiltApp, arbiter: Class): ArbiterSlice {
  if (arbiterOf(arbiter) === undefined)
    throw new TestSetupError({
      message: `app.runArbiter(${arbiter.name}): not an @Arbiter of this application`,
    });
  const name = nodeNameOf(arbiter);
  const signal = new AbortController().signal;
  const call = {
    workflow: workflowIdentityOf(built.deps),
    type: arbiter,
    name,
    executionId: "arbiter-slice",
    callId: "arbiter-slice",
    signal,
  };
  return {
    judge: async (target, answer, tenant) => {
      const spent: UsageRecord[] = [];
      const services = {
        reportUsage: (record: UsageRecord): void => {
          spent.push(record);
        },
      };
      const deps = {
        instanceOf: (cls: Class): unknown => built.deps.container.get(cls),
        modelOf: built.deps.arbiterModelFor,
        beforeModelCall: (): Promise<void> => Promise.resolve(),
        keepSpend: (usage: readonly UsageRecord[]): void => {
          spent.push(...usage);
        },
        signal,
      };
      const node = declarationOf(target)?.options.name ?? target.name;
      const frame = { ...standaloneCallFrameOf({ ...call, tenant }), services };
      const verdict = await runInFrame(frame, () => judgeAnswer(arbiter, { node, answer }, deps));
      spent.push(...verdict.usage);
      return { output: verdict.isAccepted, spend: CostReport.fromUsage(spent) };
    },
  };
}
