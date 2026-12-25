import { lazyLoad } from "../infrastructure/clock.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { rootGateOf, type RootGateParts } from "./root-build-gate.js";
import type { Turn } from "../turns/index.js";
import { quotedErrorRecordOf } from "../pii/known-records.js";
import { withTreeOrigin } from "./tree-origin.js";
import type { AnswerFit } from "./answer-fit.js";
import type { TreeMoves } from "./tree-moves.js";
import type { InterruptedRun } from "../run/continue-agent.js";
import { treesReadBy } from "./recent-ids.js";
import { recoveryTakeOf } from "./recovery-take.js";
import type { AdmitRecovery } from "./tree-move-types.js";
import type { ObservedExecution } from "./run-events.js";
import type { UnbegunRootParts } from "./unbegun-root.js";

/**
 * Continues one `running` root of this workflow (#265 S30) when its lease is free; `signal` stops
 * it like a stop of the app. `ExecutionError.IncompatibleResume` when this instance may not continue it.
 */
export type RecoverRoot = (
  record: Turn,
  signal: AbortSignal,
  /** Called once the root's lease is held and this build may continue it (#1614): it is this instance's to move. */
  onTaken?: () => void,
) => Promise<void>;

/** What continuing a root needs from its workflow's app. */
export interface RecoverRootParts extends RootGateParts {
  readonly moves: TreeMoves;
  /** Whether this build can use the answers recorded for the root (#1614); absent: it can. */
  readonly answerFit?: AnswerFit | undefined;
  /** The durable queue and the leases: a root of the queue that never began is started by a claim, not recovered (#1609). */
  readonly cancel: Pick<UnbegunRootParts, "rootQueue" | "leases" | "trees">;
}

/** A root with a cancel requested or an undo under way, ended at once on any instance (#360, #340 PR 4); `true` when it had either. */
export const endMarkedOf =
  ({ deps, moves }: Pick<RecoverRootParts, "deps" | "moves">) =>
  async ({ runId, threadId, tenantId, id, configVersion }: Turn): Promise<boolean> => {
    if (runId === null) return false;
    const startedVersion = configVersion ?? deps.config.version;
    const facts = { runId, threadId, tenantId, turnId: id, startedVersion };
    return moves.endIfEnding(await withTreeOrigin(deps, facts));
  };

/**
 * The compatibility check of `app.resume` applies (#261): a root started under another config is
 * continued only when the workflow's `onIncompatibleResume` says "resume" — otherwise it is left
 * to an instance of a compatible version (a rolling deploy) — unless it has a cancel request (#360)
 * or its automatic undo was under way (#340 PR 4), which end it on any instance. The owner is the
 * thread's.
 */
export const recoverRootOf = (parts: RecoverRootParts): RecoverRoot => {
  const { deps, moves, cancel } = parts;
  const gate = rootGateOf(parts);
  return async (record, signal, onTaken) => {
    const { runId, threadId, tenantId } = record;
    if (runId === null) return;
    const startedVersion = record.configVersion ?? deps.config.version;
    const facts = { runId, threadId, tenantId, turnId: record.id, startedVersion };
    // a cancel requested, or an undo begun, while its holder was down: ended at once, whatever
    // config it started on (#360, #340 PR 4)
    if (await moves.endIfEnding(facts)) return;
    const { rootQueue, leases, trees } = cancel;
    // loaded with the first recovery, never with the package (#205)
    const { lookedAtQueued } = await lazyLoad(import("./unbegun-root.js"));
    const take = recoveryTakeOf({ deps, answerFit: parts.answerFit }, facts, facts);
    const look = await lookedAtQueued({ deps, rootQueue, leases, trees }, facts, take);
    if (look.isLeft) return;
    const root = { ...record, runId };
    // where it rests is read under the lease the first time (`treesReadBy`)
    if (look.lease === undefined)
      await gate(root, { stamps: false, isPointKnown: treesReadBy(deps).has(runId) });
    // an answer this build cannot use: left as it is, no lease taken (#1614)
    if ((await parts.answerFit?.isLeft({ tenantId, runId })) === true) return;
    // every worker told of an answer tries for the lease, and one gets it (#1614): the checkpoint is loaded under it. The build is
    // written on the tree only under it too: a holder of another build may still move it
    const admit: AdmitRecovery = async (lease) => {
      await gate(root, { lease });
      onTaken?.();
      const { origin, contexts } = await withTreeOrigin<InterruptedRun & ObservedExecution>(
        deps,
        facts,
      );
      const thread = await deps.turns.threadOwner(deps.config.name, tenantId, threadId);
      return { origin, contexts, ownerId: thread?.owner };
    };
    await moves.recovered(facts, { signal }, admit, look.lease);
  };
};

/** A recovery problem, for the log: at risk (left to another instance) or broken. */
export interface RecoveryProblem {
  readonly code: string;
  readonly text: string;
  /** What it is about, each a kind of failure or a record of one, when its text may be another one at each look; absent = its text. */
  readonly about?: readonly string[] | undefined;
  readonly isBroken: boolean;
  readonly executionId?: string;
  readonly tenantId?: string;
}

/** The problem of one record's recovery. */
export const problemOf = (record: Turn, error: unknown): RecoveryProblem => {
  const ids = { executionId: record.runId ?? record.id, tenantId: record.tenantId };
  const told = quotedErrorRecordOf(error).message;
  return error instanceof ExecutionError.IncompatibleResume
    ? {
        code: "recovery.incompatible",
        text: `execution ${ids.executionId} is left to an instance of a compatible version: ${told}`,
        isBroken: false,
        ...ids,
      }
    : {
        code: "recovery.failed",
        text: `recovery of execution ${ids.executionId} failed: ${told}`,
        isBroken: true,
        ...ids,
      };
};
