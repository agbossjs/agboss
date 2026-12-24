import { ExecutionError } from "../core/error-families/run-errors.js";
import { withinChange } from "../core/made-change.js";
import { ExecutionOperation, SteerOutcome } from "../core/observability.js";
import { namedTenantId } from "../flow/context/tenant-context.js";
import { CheckedIdGenerator, IdGenerator } from "../infrastructure/clock.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { PendingSteer } from "../infrastructure/execution-steer.js";
import type { SteerSeam } from "../graph/agent-loop/steer-seam.js";
import { assertMayUnpause } from "./role-refusal.js";
import type { CancelThreadParts } from "./cancel-thread.js";
import { maskedOperatorReason } from "./interrupt-requests.js";
import { assertNotOwnExecution } from "./own-execution.js";
import { executionEventAt } from "./run-events.js";
import { checkedSteerOf, type CheckedSteer } from "./steer-checks.js";
import { steerReported } from "./steer-report.js";
import { assertSteeredLive } from "./steer-end.js";
import { sealedInstructionOf } from "./steer-seal.js";
import type { SteerOptions, SteerOutput } from "./steer-types.js";
import type { WorkflowApp } from "./workflow-app.js";

/** What `app.steer` needs from its workflow's app (loaded on the first steer). */
export interface SteerThreadParts extends CancelThreadParts {
  /** The workflow's `app.unpause`: what `unpause: true` lifts the freeze with, once the directive is durable. */
  readonly unpause: WorkflowApp["unpause"];
}

/** The thread's live root: the newest of its records that runs or rests; `AlreadyTerminal` when it has none. */
async function liveRootOf(
  parts: SteerThreadParts,
  thread: { readonly tenantId: string; readonly threadId: string },
) {
  const { deps } = parts;
  const records = await deps.turns.lastTurns(thread.tenantId, thread.threadId, 20);
  const live = records.filter(
    (record) =>
      record.workflow === deps.config.name &&
      record.runId !== null &&
      (record.status === "running" || record.status === "paused"),
  );
  const record = live.at(-1);
  if (record?.runId == null)
    throw new ExecutionError.AlreadyTerminal({
      message: `thread "${thread.threadId}" has no live execution: it takes no directive`,
    });
  return {
    runId: record.runId,
    threadId: thread.threadId,
    tenantId: thread.tenantId,
    startedVersion: record.configVersion ?? deps.config.version,
  };
}

/** A new directive's id: from the application's `IdGenerator`, checked as a key's text (#578) before it is kept. */
const steerIdOf = (parts: SteerThreadParts): string =>
  `steer-${new CheckedIdGenerator(parts.deps.container.get(IdGenerator)).newThreadId()}`;

/** The directive as the fence row keeps it: masked by the workflow's policy, sealed when the application seals. */
async function pendingOf(
  parts: SteerThreadParts,
  seam: SteerSeam,
  tree: ExecutionTree,
  call: CheckedSteer & { readonly steerId: string },
): Promise<Omit<PendingSteer, "claimKey">> {
  const masked = await maskedOperatorReason(parts.deps, tree.tenantId, call.instruction);
  const site = { ...tree, steerId: call.steerId };
  return {
    steerId: call.steerId,
    maskedInstruction: masked ?? call.instruction,
    createdAt: seam.clock.now().toISOString(),
    ...(seam.seal === undefined
      ? {}
      : { sealedInstruction: sealedInstructionOf(seam.seal, site, call.instruction) }),
    ...(call.targetAgent === undefined ? {} : { targetAgent: call.targetAgent }),
  };
}

/**
 * `app.steer(threadId, { tenantId, ownerId, actor, instruction, agent, unpause })` (#1529): checked before any
 * store is read, the caller's thread and owner checked as `app.pause` checks them, its live root found, the
 * directive recorded on the root's fence row in one transaction with its refusals and the status-history row
 * naming the actor, then told (`steer.recorded`, and `steer.superseded` for the one it replaced). With
 * `unpause`, an operator's pause is lifted only after that: the next agent reads the directive.
 */
export async function steerThread(
  parts: SteerThreadParts,
  threadId: string,
  options: SteerOptions,
): Promise<SteerOutput> {
  const thread = { tenantId: namedTenantId(options.tenantId), threadId };
  const call = await parts.admit({ operation: ExecutionOperation.Steer, ...thread }, async () => {
    // the tenant id, then the thread id, the actor, the instruction and the agent (`checkedCallers` checks the tenant)
    const checked = checkedSteerOf(parts.deps, thread, options);
    // nothing is recorded for a call whose `unpause` this instance's role would refuse after it
    if (options.unpause === true) assertMayUnpause(parts.role);
    await parts.known({ ...thread, ownerId: options.ownerId });
    return checked;
  });
  const seam = parts.deps.steering;
  const state = await liveRootOf(parts, thread);
  const tree = { tenantId: thread.tenantId, rootExecutionId: state.runId };
  // nothing is recorded for a step's call whose `unpause` would be refused after it (#1857)
  if (options.unpause === true) assertNotOwnExecution(tree, threadId);
  const steerId = steerIdOf(parts);
  const steer = await pendingOf(parts, seam, tree, { ...call, steerId });
  const recorded = await parts.leases.recordSteer(tree, {
    steer,
    ownerId: options.ownerId,
    transition: { ...thread, actor: call.actor.id, reason: `steer ${steerId}` },
  });
  // the tree may have ended as the directive landed: then it is cleared and the call refused (#1529)
  await assertSteeredLive(parts.deps, state, steerId);
  // the directive is recorded: whatever fails from here on, it stays
  return withinChange(() =>
    toldAndUnpaused(parts, { state, tree, thread, call, steerId, options }, recorded),
  );
}

/** A recorded directive told to whoever listens, and the operator's pause lifted when the call asked for it. */
async function toldAndUnpaused(
  parts: SteerThreadParts,
  at: {
    readonly state: Awaited<ReturnType<typeof liveRootOf>>;
    readonly tree: ExecutionTree;
    readonly thread: { readonly threadId: string };
    readonly call: CheckedSteer;
    readonly steerId: string;
    readonly options: SteerOptions;
  },
  recorded: Awaited<ReturnType<SteerThreadParts["leases"]["recordSteer"]>>,
): Promise<SteerOutput> {
  const { state, tree, thread, call, steerId, options } = at;
  const seam = parts.deps.steering;
  const base = executionEventAt(state, parts.deps);
  const told = { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId };
  const { observer } = parts.deps;
  await steerReported(seam, observer, base, {
    ...told,
    steerId,
    outcome: SteerOutcome.Recorded,
    targetAgent: call.targetAgent,
    actor: call.actor,
  });
  const { superseded } = recorded;
  if (superseded !== undefined)
    await steerReported(seam, observer, base, {
      ...told,
      steerId: superseded.steerId,
      outcome: SteerOutcome.Superseded,
      targetAgent: superseded.targetAgent,
    });
  const unpaused = options.unpause === true && (await unpausedFor(parts, tree, thread, options));
  return { executionId: state.runId, steerId, unpaused };
}

/**
 * `unpause: true`: the operator's pause lifted through `app.unpause` when the thread is frozen from outside; `false`
 * when it is not. Another operator who lifts it between the read and the call makes this call's unpause refused
 * (`PauseError.NotPaused`) — the directive stays recorded.
 */
async function unpausedFor(
  parts: SteerThreadParts,
  tree: ExecutionTree,
  thread: { readonly threadId: string },
  options: SteerOptions,
): Promise<boolean> {
  if ((await parts.leases.pauseOf(tree)).pause === undefined) return false;
  await parts.unpause(thread.threadId, {
    ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
    ...(options.ownerId === undefined ? {} : { ownerId: options.ownerId }),
    // the operator who steers is the one who lifts the pause: the history names them, not the thread's owner (#1626)
    actor: options.actor,
  });
  return true;
}
