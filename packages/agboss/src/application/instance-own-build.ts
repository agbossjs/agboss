import type { StreamRecording } from "../app/stream-recording.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { describedDataOf } from "../describe/describe-data.js";
import type { ExpectationRecorder } from "./expectation-reservoir.js";
import type { ExpectationParts } from "./instance-expectations.js";
import { OwnBuild } from "../app/own-build.js";
import { assignmentOf, pinSuffixOf } from "../app/tree-assignment.js";
import type { QueuedChildExecution } from "../infrastructure/child-execution-queue.repository.js";
import type { RemoteChildren } from "../flow/runtime/remote/remote-child.js";
import type { StartedBuild } from "../manifest/build-status.js";
import { resumeSnapshotOf } from "../resume/resume-contracts.js";
import { snapshotHashOf } from "../resume/resume-snapshot.js";
import { versionOf, type BuildStore } from "../turns/index.js";
import { businessClockOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import { rememberOwnBuild } from "./cluster-demand.js";
import type { AssembledApplication } from "./assemble.js";
import type { ReflectionRecorder } from "../reflection/recorder.js";
import { applicationDeclarationOf } from "./application.js";
import type { InstanceParts } from "./instance-parts.js";
import type { PauseNoticeHub } from "./pause-notice-hub.js";
import type { PauseReflection } from "./pause-reflection.js";
import type { ExecutionRole } from "../app/execution-role.js";

/**
 * The instance's build for the store (#1465, ADR-0043): its resume snapshot read from the assembly — the same facts
 * `agboss describe --json` carries — and the identity the executions it starts are named by. `buildId` is the
 * manifest hash of an attested build (ADR-0042); without one (Day 0, a test, an unattested start) it is the hash of the
 * snapshot and the workflows' config hashes, so an edit of a prompt or a body still ranks a new build. `undefined`
 * when the records are a store written before the build store (an own `ExecutionRecordRepository` not yet ported).
 */
export function ownBuildOf(
  assembled: AssembledApplication,
  build: StartedBuild | undefined,
  parts: {
    readonly infrastructure: Infrastructure;
    readonly log: FrameworkLog;
    readonly contexts: Pick<RuntimeContexts, "application">;
    /** Counts an execution left to a newer build for its snapshot's format (the metric, when the instance has a meter). */
    readonly onNewerFormat?: (() => void) | undefined;
    /** `false`: an operator's read of the store: the instance registers no build. */
    readonly registers?: boolean | undefined;
    /** The instance's execution role (#1614). */
    readonly role?: ExecutionRole | undefined;
    /** Whether the instance is a canary (#1665). */
    readonly isCanary?: boolean | undefined;
  },
): OwnBuild | undefined {
  const { records, clock } = parts.infrastructure;
  // a store of its own written before the build store has none: the 0.1.1 rule applies to what it holds
  if (typeof (records.builds as BuildStore | undefined)?.registerBuild !== "function")
    return undefined;
  const described = describedDataOf(assembled, "base");
  const snapshot = resumeSnapshotOf(assembled.name, described.workflows);
  const snapshotHash = snapshotHashOf(snapshot);
  const buildId =
    build?.buildId ??
    versionOf({
      snapshotHash,
      workflows: Object.fromEntries(described.workflows.map((one) => [one.name, one.configHash])),
    });
  return new OwnBuild({
    application: assembled.name,
    instanceId: parts.contexts.application.instanceId,
    buildId,
    snapshot,
    snapshotHash,
    ...(build?.reason === undefined ? {} : { unattestedReason: build.reason }),
    records: records.builds,
    deployment: assembled.deployment,
    clock,
    log: parts.log,
    registers: parts.registers,
    ...{ role: parts.role, isCanary: parts.isCanary },
    ...(parts.onNewerFormat === undefined ? {} : { onNewerFormat: parts.onNewerFormat }),
  });
}

/**
 * The snapshot of this build kept for a child it queued. A failure fails no child: its own build can start it, and the next child
 * or root this instance queues tries again, or its next beat when it beats (an isolated fork does not), so it is said in the log.
 */
async function keptChildSnapshot(
  ownBuild: OwnBuild | undefined,
  { tenantId, executionId }: Pick<QueuedChildExecution, "tenantId" | "executionId">,
): Promise<void> {
  await ownBuild?.keepSnapshot().catch((error: unknown) => {
    ownBuild.log.warn(
      "child-queue.snapshot-unsaved",
      `child ${executionId} is queued; whether the snapshot of its build is stored is unknown, and without it another build cannot start the child: ${String(error)}`,
      { executionId, tenantId },
    );
  });
}

/** The parts every workflow of an instance shares: what its children's queue names the build by, once it registered (#1465). */
export const withBuild = <
  TOwn extends {
    readonly ownBuild?: OwnBuild | undefined;
    readonly infrastructure: Pick<Infrastructure, "executionTrees" | "rootQueue">;
  },
  TInstance extends { readonly remoteChildren: RemoteChildren },
>(
  own: TOwn,
  instance: TInstance,
): TOwn & TInstance & { readonly remoteChildren: RemoteChildren } => ({
  ...own,
  ...instance,
  remoteChildren: {
    ...instance.remoteChildren,
    build: () => own.ownBuild?.ref,
    keepSnapshot: (child) => keptChildSnapshot(own.ownBuild, child),
    pinOf: async (tree) => {
      const { executionTrees, rootQueue } = own.infrastructure;
      return pinSuffixOf(await assignmentOf(executionTrees, rootQueue, tree));
    },
  },
});

/** The instance's expectations (#1550), their module loaded when the instance is built, never with the root. */
export const expectationsOf = async (
  assembled: AssembledApplication,
  parts: ExpectationParts,
): Promise<ExpectationRecorder> =>
  (await lazyLoad(import("./instance-expectations.js"))).expectationsOf(assembled, parts);

/** What records the instance's ended runs and pauses for reflection (#1664). */
interface ReflectionParts {
  readonly reflection: ReflectionRecorder | undefined;
  readonly pauseReflection: PauseReflection | undefined;
}

/** The instance's recorder, its modules loaded when the instance is built, and its pauses told to it from now on; none when the application records nothing. */
const reflectionOf = async (
  { reflection: settings }: AssembledApplication,
  { infrastructure, log }: { readonly infrastructure: Infrastructure; readonly log: FrameworkLog },
  expectations: ExpectationRecorder,
  notices: Pick<PauseNoticeHub, "tallyTo">,
): Promise<ReflectionParts> => {
  if (settings === undefined) return { reflection: undefined, pauseReflection: undefined };
  const { ReflectionRecorder: Recorder } = await lazyLoad(import("../reflection/recorder.js"));
  const { pauseReflectionOf } = await lazyLoad(import("./pause-reflection.js"));
  const { identityOf } = await lazyLoad(import("../app/reflection-hook.js"));
  const { executionTrees, rootQueue, reflectionRollups, records } = infrastructure;
  const recorder = new Recorder(reflectionRollups, settings, log, undefined, async (run) => {
    const tree = { tenantId: run.tenantId, rootExecutionId: run.executionId };
    const pin = await assignmentOf(executionTrees, rootQueue, tree);
    return { experimentId: pin?.experimentId, variantId: pin?.variantId };
  });
  const pauseReflection = pauseReflectionOf({
    recorder,
    settings,
    records,
    identity: identityOf({ expectations }),
    clock: businessClockOf(infrastructure),
  });
  notices.tallyTo(pauseReflection);
  return { reflection: recorder, pauseReflection };
};

/** The instance's build (#1465), its expectations (#1550) and its hold policy with its metric (#1552: `@Application({ holdPolicy })` as declared, no profile changes it). */
export async function buildPartsOf(
  assembled: AssembledApplication,
  observed: Pick<InstanceParts, "onHoldPolicyAction" | "onQuotaSkip" | "scheduleMeters"> & {
    readonly streamRecording: StreamRecording | undefined;
    readonly onNewerFormat: Parameters<typeof ownBuildOf>[2]["onNewerFormat"];
    readonly expectationMeters: Pick<ExpectationParts, "onEnded" | "onSoftLimit">;
  },
  parts: Parameters<typeof ownBuildOf>[2] extends infer P
    ? Omit<P, "onNewerFormat"> & {
        readonly build: StartedBuild | undefined;
        readonly clock: ExpectationParts["clock"];
        /** Where the pauses the instance changes are told. */
        readonly notices: Pick<PauseNoticeHub, "tallyTo">;
      }
    : never,
): Promise<
  Pick<
    InstanceParts,
    | "holdPolicy"
    | "onHoldPolicyAction"
    | "onQuotaSkip"
    | "pendingCallWarningAfter"
    | "scheduleMeters"
  > & {
    ownBuild: OwnBuild | undefined;
    expectations: ExpectationRecorder;
    streamRecording: StreamRecording | undefined;
  } & ReflectionParts
> {
  const { build, clock, notices, ...rest } = parts;
  const declared = applicationDeclarationOf(assembled.application)?.options;
  const ownBuild = ownBuildOf(assembled, build, { ...rest, onNewerFormat: observed.onNewerFormat });
  rememberOwnBuild(rest.infrastructure, ownBuild);
  const expectations = await expectationsOf(assembled, {
    clock,
    ownBuild,
    ...observed.expectationMeters,
  });
  return {
    ownBuild,
    expectations,
    ...(await reflectionOf(assembled, parts, expectations, notices)),
    holdPolicy: declared?.holdPolicy,
    pendingCallWarningAfter: declared?.pendingCallWarningAfter,
    onHoldPolicyAction: observed.onHoldPolicyAction,
    onQuotaSkip: observed.onQuotaSkip,
    scheduleMeters: observed.scheduleMeters,
    streamRecording: observed.streamRecording,
  };
}
