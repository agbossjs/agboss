import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { emptyCheckpoint } from "../../langchain-adapter/checkpoints.js";
import type { ExecutionLease } from "../../infrastructure/execution-lease.repository.js";
import { effectKeyForTesting } from "./effect-key.js";
import { CanaryLedger, type ErasureStores, type Subject } from "./erasure-data.js";
import { keyOf } from "./fenced-effect-data.js";
import { intentOf } from "./outbound-call-data.js";
import { actorOf } from "./erasure-plant-records.js";
import { settledBecause, settlingOf } from "./outbound-call-settle-data.js";
import type { OutboundCallRepository } from "../../infrastructure/outbound-call.repository.js";

/**
 * What the erasure contract plants through the effect stores and the checkpoint saver (#1472): a fenced effect's result and
 * its business result's facts, an outbound call's request, result, failure and settlement, the agent loop's checkpoint and its writes.
 */

const scopedOf = (subject: Subject) => ({
  ownerId: subject.ownerId,
  threadId: subject.threadId,
  rootExecutionId: subject.rootExecutionId,
});

/** The fenced effect stores' rows of `subject`: a plain effect and one under a business key. */
export async function plantFencedEffects(
  stores: ErasureStores,
  subject: Subject,
  lease: ExecutionLease,
  ledger: CanaryLedger,
): Promise<void> {
  const effects = stores.fencedEffects;
  if (effects === undefined) return;
  const plain = effectKeyForTesting(keyOf(lease, "charge"), scopedOf(subject));
  await effects.runOnce(plain, () => ({ receipt: ledger.of(subject, "fencedEffects.result") }));
  const business = effectKeyForTesting(
    keyOf(lease, "charge", `${subject.rootExecutionId}:business:1`),
    {
      ...scopedOf(subject),
      businessKey: `order:${subject.ownerId}`,
      fingerprint: ledger.of(subject, "fencedEffects.fingerprint"),
      origin: {
        executionId: subject.rootExecutionId,
        nodeId: ledger.of(subject, "fencedEffects.origin"),
        visitNumber: 1,
      },
    },
  );
  await effects.runOnce(business, () => ({
    receipt: ledger.of(subject, "fencedEffects.business"),
  }));
}

/** The outbound call rows of `subject`: one completed, one failed and two settled by an operator. */
export async function plantOutboundCalls(
  stores: ErasureStores,
  subject: Subject,
  lease: ExecutionLease,
  ledger: CanaryLedger,
): Promise<void> {
  const calls = stores.outboundCalls;
  if (calls === undefined) return;
  const done = effectKeyForTesting(keyOf(lease, "done"), scopedOf(subject));
  await calls.saveIfAbsent(
    done,
    intentOf(done, {
      request: JSON.stringify({ card: ledger.of(subject, "outboundCalls.request") }),
    }),
  );
  await calls.markCompleted(
    done,
    "owner-1",
    JSON.stringify({ receipt: ledger.of(subject, "outboundCalls.result") }),
    null,
  );
  // two calls whose attempt is still open: what a writer frozen mid-call would complete or fail when it thaws
  for (const open of ["open-done", "open-failed"])
    await calls.saveIfAbsent(
      effectKeyForTesting(keyOf(lease, open), scopedOf(subject)),
      intentOf(effectKeyForTesting(keyOf(lease, open), scopedOf(subject))),
    );
  const failed = effectKeyForTesting(keyOf(lease, "failed"), scopedOf(subject));
  await calls.saveIfAbsent(failed, intentOf(failed));
  await calls.markFailed(
    failed,
    "owner-1",
    { name: "Error", code: "declined", message: ledger.of(subject, "outboundCalls.failure") },
    null,
  );
  await plantSettledCalls(calls, subject, lease, ledger);
}

/** Two calls settled by an operator: a person nothing else names (gone with their call's data), and an actor of the plan. */
async function plantSettledCalls(
  calls: OutboundCallRepository,
  subject: Subject,
  lease: ExecutionLease,
  ledger: CanaryLedger,
): Promise<void> {
  const operators = {
    settled: ledger.of(subject, "outboundCalls.settledBy"),
    "settled-by-actor": actorOf(subject.tenantId, "x"),
  };
  for (const [name, id] of Object.entries(operators)) {
    const settled = effectKeyForTesting(keyOf(lease, name), scopedOf(subject));
    await calls.saveIfAbsent(settled, intentOf(settled));
    const why = ledger.of(subject, "outboundCalls.settledFor");
    await calls.settle(settlingOf(settled, settledBecause(why, { id })));
  }
}

const configOf = (subject: Subject, checkpointId?: string): RunnableConfig => ({
  configurable: {
    thread_id: subject.rootExecutionId,
    checkpoint_ns: "",
    tenant_id: subject.tenantId,
    root_execution_id: subject.rootExecutionId,
    ...(checkpointId === undefined ? {} : { checkpoint_id: checkpointId }),
  },
});

/** One checkpoint of `subject`'s tree and one write of its task. */
export async function plantCheckpoints(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const saver = stores.checkpointer;
  if (saver === undefined) return;
  const checkpoint = {
    ...emptyCheckpoint(),
    id: `checkpoint-${subject.rootExecutionId}`,
    channel_values: { messages: [ledger.of(subject, "checkpointer.checkpoint")] },
    channel_versions: { messages: 1 },
  };
  await saver.put(
    configOf(subject),
    checkpoint,
    { source: "input", step: 1, parents: { "": ledger.of(subject, "checkpointer.metadata") } },
    { messages: 1 },
  );
  // as LangGraph hands the next call: the config `put` returned, under the run's own tenant and tree
  await saver.putWrites(
    configOf(subject, checkpoint.id),
    [["messages", ledger.of(subject, "checkpointer.write")]],
    `task-${subject.rootExecutionId}`,
  );
}
