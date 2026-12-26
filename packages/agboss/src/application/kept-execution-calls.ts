import type { BuiltApp } from "../app/create-app.js";
import type { ForkSources } from "../app/fork.js";
import type { AnyTenantApp } from "../app/types.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { RoutedExecute } from "./dry-run-execute.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { feedbackCallOf } from "./execution-feedback.js";

/** What the calls on a kept execution need of their instance. */
export interface KeptExecutionSources {
  /** The history, and the lease store: where an erased execution is still marked (#1621). */
  readonly surface: Pick<
    Infrastructure,
    | "executionHistory"
    | "executionLeases"
    | "auditLog"
    | "actorKeyring"
    | "outboundCalls"
    | "idGenerator"
  >;
  readonly workflows: readonly BuiltApp[];
  /** Runs a call and settles the entries its steps logged before it returns (#1610). */
  readonly settled: <TResult>(call: () => Promise<TResult>) => Promise<TResult>;
  /** `execute` on a workflow over other parts than the instance's (#1621): under the same role and dry run as the instance's own. */
  readonly executeOn: (workflow: BuiltApp) => AnyTenantApp["execute"];
  /** Builds a temporary workflow set under `overrides.profile` for a dry-run fork (#1621). */
  readonly withProfile?: ForkSources["withProfile"];
}

/** The calls of an instance on an execution its history keeps: feedback on it (#1030) and a fork of it (#1621). */
export const keptExecutionCallsOf = (
  { surface, workflows, settled, executeOn, withProfile }: KeptExecutionSources,
  appOf: () => Pick<AnyTenantApp, "execute">,
): Pick<AnyTenantApp, "recordFeedback" | "fork"> => ({
  ...feedbackCallOf({ history: surface.executionHistory, workflows }),
  fork: async (request) =>
    settled(async () => {
      // loaded on the first fork, never with the root: few applications make one
      const { forkIn } = await lazyLoad(import("../app/fork.js"));
      return forkIn(
        {
          history: surface.executionHistory,
          workflows,
          marks: surface.executionLeases,
          auditLog: surface.auditLog,
          outboundCalls: surface.outboundCalls,
          actorKeyring: surface.actorKeyring,
          newThreadId: () => surface.idGenerator.newThreadId(),
          ...(withProfile === undefined ? {} : { withProfile }),
          execute: async (start, input, options, on) => {
            const execute = on === undefined ? appOf().execute : executeOn(on);
            return (execute as RoutedExecute)(start, input, options);
          },
        },
        request,
      );
    }),
});
