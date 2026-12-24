import { ExecutionError } from "../core/error-families/run-errors.js";
import { decideResume } from "./resume-gate.js";
import { restingPointOfRoot } from "./resting-point.js";
import type { Turn } from "../turns/index.js";
import type { RecoverRootParts } from "./recover-root.js";
import { withTreeOrigin } from "./tree-origin.js";

/**
 * Expires the due pauses of one resting root of this workflow (#941): the expiry look found a
 * pause past its deadline under it. `signal` stops it like a stop of the app. A root started under
 * another config is left to an instance of a compatible version (as a resume or a recovery is);
 * anything else — a lease not free, a tree not resting, no pause due — is the move's to decide.
 */
export type ExpireRoot = (
  record: Turn,
  signal: AbortSignal,
  /** Called once, when the tree is this instance's to move (a lease held, a pause due); never for a no-op. */
  onTaken?: () => void,
) => Promise<void>;

export const expireRootOf =
  ({ deps, moves, current, policy, ownBuild }: RecoverRootParts): ExpireRoot =>
  async (record, signal, onTaken) => {
    const { runId, threadId, tenantId } = record;
    if (runId === null) return;
    const startedVersion = record.configVersion ?? deps.config.version;
    const started = {
      workflowVersion: record.configVersion ?? "",
      configHash: record.configHash ?? "",
    };
    const request = {
      tenantId,
      rootExecutionId: runId,
      threadId,
      paused: started,
      current,
      policy,
      rootWorkflow: deps.config.name,
      point: () => restingPointOfRoot(deps, { tenantId, runId, workflow: deps.config.name }),
    };
    try {
      await decideResume(ownBuild, request, { stamps: false });
      const facts = { runId, threadId, tenantId, turnId: record.id, startedVersion };
      const interrupted = await withTreeOrigin(deps, facts);
      const owner = await deps.turns.threadOwner(deps.config.name, tenantId, threadId);
      const call = { signal, ownerId: owner?.owner };
      // the build is written on the tree only under its lease: a holder of another build may still move it
      const admit = () => decideResume(ownBuild, request);
      await moves.expired(interrupted, call, { onTaken, admit });
    } catch (error) {
      if (error instanceof ExecutionError.IncompatibleResume) return;
      throw error;
    }
  };
