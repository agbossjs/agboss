import type { AdmittingLease } from "./root-admission.js";
import { rootGateOf } from "./root-build-gate.js";
import type { Turn } from "../turns/index.js";
import type { RecoverRootParts } from "./recover-root.js";
import { treesReadBy } from "./recent-ids.js";

/**
 * Expires the due pauses of one resting root of this workflow (#941): the expiry look found a
 * pause past its deadline under it. `signal` stops it like a stop of the app. A root started under
 * another config is left to an instance of a compatible version (as a resume or a recovery is):
 * `ExecutionError.IncompatibleResume`, which the look keeps (#786). Anything else — a lease not free, a tree not resting, no pause due — is the move's to decide.
 */
export type ExpireRoot = (
  record: Turn,
  signal: AbortSignal,
  /** Called once, when the tree is this instance's to move (a lease held, a pause due); never for a no-op. */
  onTaken?: () => void,
) => Promise<void>;

export const expireRootOf =
  (parts: RecoverRootParts): ExpireRoot =>
  async (record, signal, onTaken) => {
    const { deps, moves } = parts;
    const gate = rootGateOf(parts);
    const { runId, threadId, tenantId } = record;
    if (runId === null) return;
    const startedVersion = record.configVersion ?? deps.config.version;
    const root = { ...record, runId };
    // where it rests is read under the lease the first time (`treesReadBy`)
    await gate(root, { stamps: false, isPointKnown: treesReadBy(deps).has(runId) });
    const facts = { runId, threadId, tenantId, turnId: record.id, startedVersion };
    const owner = await deps.turns.threadOwner(deps.config.name, tenantId, threadId);
    const call = { signal, ownerId: owner?.owner };
    // the build is written on the tree only under its lease: a holder of another build may still move it
    const admit = (lease: AdmittingLease) => gate(root, { lease });
    await moves.expired(facts, call, { onTaken, admit });
  };
