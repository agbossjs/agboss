import type { ExecutionLease } from "../../infrastructure/execution-lease.repository.js";
import { StatusTrigger, ThreadStatus } from "../../turns/index.js";
import { newMessage } from "./a2a-direct-message-data.js";
import { newTask, saved } from "./a2a-task-data.js";
import { effectKeyForTesting } from "./effect-key.js";
import type { ErasureStores } from "./erasure-data.js";
import { keyOf, leaseOf } from "./fenced-effect-data.js";
import { pinOf } from "./experiment-data.js";
import { fileOf } from "./file-contract-support.js";
import { intentOf } from "./outbound-call-data.js";
import { pausedRunOf } from "./paused-execution-data.js";
import { queuedRoot } from "./queued-root.js";
import { firedFor } from "./erasure-plant-schedule.js";
import { plantedTurn } from "./tree-data-probe-turn.js";
import { MARKED_WRITES, treeOf, type PlantedRow, type RowKeys } from "./tree-data-probe-writers.js";

/**
 * One row of one collection at a time (#1689): what the tree data probe contract plants alone in a world, so that a probe that
 * forgets one table of several, or one of the keys a table is found by, has nothing else to answer "held" for. The row is a
 * CHILD execution's wherever the collection names an execution, of a tree whose root is another id.
 */

/** The key of an effect of the child, which leases by its own id: the row's tree is the root all the same. */
async function childEffect(stores: ErasureStores, keys: RowKeys, business = false) {
  const lease: ExecutionLease = await leaseOf(stores, keys.child, undefined, keys.tenantId);
  return effectKeyForTesting(keyOf(lease), {
    ...{ ownerId: keys.ownerId, threadId: keys.threadId, rootExecutionId: keys.root },
    ...(business
      ? {
          businessKey: `order:${keys.child}`,
          fingerprint: "fingerprint",
          origin: { executionId: keys.child, nodeId: "charge-action", visitNumber: 1 },
        }
      : {}),
  });
}

const SERVICE_ROWS: readonly PlantedRow[] = [
  {
    ...{ store: "pausedExecutions", collection: "paused_executions" },
    foundBy: ["execution", "thread"],
    plant: async (stores, keys) => {
      const paused = pausedRunOf(keys.threadId, keys.child);
      await stores.pausedExecutions?.save({
        ...paused,
        run: { ...paused.run, tenantId: keys.tenantId },
      });
    },
  },
  {
    // its thread is there beside it (a turn needs one): only the execution asks the turn on its own
    ...{ store: "records", collection: "terns", foundBy: ["execution"] },
    plant: async ({ records }, keys) => {
      const { tenantId, ownerId, threadId } = keys;
      await records?.createThread({ workflow: "desk-workflow", tenantId, ownerId, threadId });
      await records?.append(plantedTurn(keys));
    },
  },
  {
    ...{ store: "records", collection: "threads", foundBy: ["thread"] },
    plant: ({ records }, { tenantId, ownerId, threadId }) =>
      records?.createThread({ workflow: "desk-workflow", tenantId, ownerId, threadId }) ??
      Promise.resolve(),
  },
  {
    // a mark's history row: written by the lease store, erased and probed by the record store
    ...{ store: "records", collection: "thread_status_transitions", foundBy: ["thread"] },
    plant: ({ leases }, keys) =>
      leases.requestCancel(treeOf(keys), {
        ...{ tenantId: keys.tenantId, threadId: keys.threadId },
        ...{ toStatus: ThreadStatus.Cancelling, trigger: StatusTrigger.Cancel, actor: "clerk" },
      }),
  },
  {
    ...{ store: "a2aTasks", collection: "a2a_tasks", foundBy: ["root", "thread"] },
    plant: async ({ a2aTasks }, { tenantId, ownerId, threadId, root }) => {
      if (a2aTasks !== undefined)
        await saved(a2aTasks, newTask(root, { tenantId, ownerId, contextId: threadId }));
    },
  },
  {
    ...{ store: "a2aDirectMessages", collection: "a2a_direct_messages", foundBy: ["thread"] },
    plant: ({ a2aDirectMessages }, { tenantId, ownerId, threadId }) =>
      a2aDirectMessages?.saveIfAbsent(
        newMessage("direct-1", { tenantId, ownerId, contextId: threadId }),
      ) ?? Promise.resolve(),
  },
  {
    ...{ store: "a2aFiles", collection: "files", foundBy: ["execution"] },
    plant: (stores, { tenantId, child }) =>
      stores.a2aFiles?.save(fileOf({ tenantId, ownerId: child, fileId: "file-1" })) ??
      Promise.resolve(),
  },
  {
    ...{ store: "rootQueue", collection: "root_execution_queue", foundBy: ["root", "thread"] },
    plant: (stores, { tenantId, ownerId, threadId, root }) =>
      stores.rootQueue?.enqueue(queuedRoot(root, { tenantId, ownerId, threadId })) ??
      Promise.resolve(),
  },
  {
    ...{ store: "experiments", collection: "agboss_experiment_sticky_pins", foundBy: ["thread"] },
    plant: ({ experiments }, { tenantId, ownerId, threadId, root }) =>
      experiments?.pin(pinOf(threadId, "v1", { tenantId, ownerId }), {
        ...{ rootExecutionId: root, ownerId, threadId },
      }) ?? Promise.resolve(),
  },
  {
    ...{ store: "fencedEffects", collection: "fenced_effect_results", foundBy: ["root", "thread"] },
    plant: async (stores, keys) =>
      stores.fencedEffects?.runOnce(await childEffect(stores, keys), () => "receipt"),
  },
  {
    ...{ store: "fencedEffects", collection: "fenced_effect_business_results" },
    foundBy: ["root", "thread"],
    plant: async (stores, keys) =>
      stores.fencedEffects?.runOnce(await childEffect(stores, keys, true), () => "receipt"),
  },
  {
    ...{ store: "outboundCalls", collection: "outbound_calls", foundBy: ["root", "thread"] },
    plant: async (stores, keys) => {
      const call = await childEffect(stores, keys);
      const intent = intentOf(call, { rootExecutionId: keys.root, executionId: keys.child });
      await stores.outboundCalls?.saveIfAbsent(call, intent);
    },
  },
  {
    // a slot that fired names the tree it started (#1615)
    ...{ store: "schedules", collection: "agboss_schedule_fires", foundBy: ["root"] },
    plant: async ({ schedules }, { tenantId, root }) => {
      if (schedules !== undefined) await firedFor(schedules, tenantId, root);
    },
  },
];

/** Every row the contract plants, each alone. */
export const PLANTED_ROWS: readonly PlantedRow[] = [...MARKED_WRITES, ...SERVICE_ROWS];
