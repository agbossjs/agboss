import { assertUndoReadable } from "./ended-tree.js";
import type { CancelCommand } from "./cancel-paused.js";
import { writeCancelRequest, type CancelParts } from "./cancel-requests.js";
import type { ThreadKey } from "./live-runs.js";
import { liveRootsOf } from "./thread-roots.js";

/**
 * `app.cancel` and `app.stop` on an instance that holds no tree lease (an `Ingress`, #1614): every `running` or `paused` root of
 * the thread gets the durable request — the lease row's mark, the tree key and the thread's history row — and nothing else.
 * A `running` root's holder reads it at its next renewal; a `paused` one is ended, with its undo, by the recovery sweep of a
 * worker (`endRestingCancelled`). A cancel of a tree whose checkpoint no key opens fails closed before its mark is written, as
 * it does on any instance. `true` when any root was asked.
 */
export async function markedOnly(
  parts: CancelParts,
  thread: ThreadKey,
  command: CancelCommand,
): Promise<boolean> {
  const { deps } = parts;
  const alive = await liveRootsOf(deps, thread);
  for (const { runId, configVersion } of alive)
    await assertUndoReadable(
      parts,
      {
        runId,
        threadId: thread.threadId,
        tenantId: thread.tenantId,
        startedVersion: configVersion ?? deps.config.version,
      },
      command,
    );
  for (const { runId } of alive)
    await writeCancelRequest(
      parts,
      { tenantId: thread.tenantId, rootExecutionId: runId },
      {
        requestedAt: parts.clock.now().toISOString(),
        ownerId: command.ownerId ?? null,
        reason: command.reason,
        threadId: thread.threadId,
        kind: command.kind,
        mode: command.mode,
      },
    );
  return alive.length > 0;
}
