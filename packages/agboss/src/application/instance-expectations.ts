import { declarationOf } from "../flow/decorators/declaration.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { OwnBuild } from "../app/own-build.js";
import type { Clock } from "../infrastructure/clock.js";
import type { AssembledApplication } from "./assemble.js";
import { ExpectationRecorder, type ExpectationRecorderParts } from "./expectation-reservoir.js";
import { softLimitsOver, type SoftLimitOptions } from "./soft-limits.js";

/** What an instance's expectations are made of: its clock and build, and where its figures are metered. */
export type ExpectationParts = {
  readonly clock: Clock;
  readonly ownBuild: OwnBuild | undefined;
} & Pick<ExpectationRecorderParts, "onEnded" | "onSoftLimit">;

/**
 * The instance's expectations (#1550): the window of its ended executions, the identity their summaries are
 * stamped with — its build and snapshot (read when an execution ends: the build registers after the
 * workflows' deps are made) and its profiles — and each workflow's soft limits, its own over the
 * application's `defaults.softLimits`.
 */
export function expectationsOf(
  assembled: AssembledApplication,
  parts: ExpectationParts,
): ExpectationRecorder {
  const limits = new Map<string, SoftLimitOptions | undefined>(
    assembled.workflows.map((workflow) => {
      const declaration = declarationOf(workflow.graph.type);
      const own =
        declaration?.kind === ComponentKind.Workflow ? declaration.options.softLimits : undefined;
      return [workflow.config.name, softLimitsOver(assembled.softLimits, own)];
    }),
  );
  const profile = assembled.profiles.length === 0 ? "base" : assembled.profiles.join("+");
  return new ExpectationRecorder({
    clock: parts.clock,
    identity: () => ({
      buildId: parts.ownBuild?.ref?.buildId ?? parts.ownBuild?.sources.buildId,
      snapshotHash: parts.ownBuild?.sources.snapshotHash,
      profile,
    }),
    softLimitsOf: (workflow) => limits.get(workflow),
    onEnded: parts.onEnded,
    onSoftLimit: parts.onSoftLimit,
  });
}
