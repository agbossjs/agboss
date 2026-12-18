import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { assertUndoReadable } from "./ended-tree.js";
import type { CancelCommand } from "./cancel-paused.js";
import { writeCancelRequest, type CancelParts } from "./cancel-requests.js";
import type { ThreadKey } from "./live-runs.js";

/** A record's status is text: it may be compared with these. */
const RUNNING: string = ExecutionRecordStatus.Running;
const PAUSED: string = ExecutionRecordStatus.Paused;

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
  const records = await deps.turns.lastTurns(thread.tenantId, thread.threadId, 20);
  const alive = records.filter(
    (record) =>
      (record.status === RUNNING || record.status === PAUSED) &&
      record.workflow === deps.config.name &&
      record.runId !== null,
  );
  for (const record of alive) {
    const runId = record.runId ?? "";
    await assertUndoReadable(
      deps,
      {
        runId,
        threadId: thread.threadId,
        tenantId: thread.tenantId,
        startedVersion: record.configVersion ?? deps.config.version,
      },
      command,
    );
  }
  for (const record of alive)
    await writeCancelRequest(
      parts,
      { tenantId: thread.tenantId, rootExecutionId: record.runId ?? "" },
      {
        requestedAt: parts.clock.now().toISOString(),
        ownerId: command.ownerId ?? null,
        reason: command.reason,
        threadId: thread.threadId,
        ...(command.kind === undefined ? {} : { kind: command.kind, mode: command.mode }),
      },
    );
  return alive.length > 0;
}
