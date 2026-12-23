import type { Class } from "../components/injection.js";
import { ChildExecutionQueueRepository } from "../infrastructure/child-execution-queue.repository.js";
import { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import { ExecutionStreamRepository } from "../infrastructure/execution-stream.repository.js";
import { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import { BaseCheckpointSaver } from "../langchain-adapter/checkpoints.js";
import type { AssemblyWarning } from "./start-log.js";
import { isInMemory, type ImplementationChoice } from "./implementations.js";

/**
 * The warnings of a store that stays in memory under durable storage (review 0.1.4, I-6): the root queue and the
 * execution stream have a built-in in-memory default, so a database driver that does not provide them (a satellite
 * not yet updated) leaves them in the process's memory while every other store is durable.
 */

/**
 * The contracts an execution lives in: one of them outside this process's memory means an execution is expected to outlive it.
 * A ledger or a history kept durably says nothing of that: the executions themselves may all be in memory.
 */
const EXECUTION_CONTRACTS: readonly Class[] = [
  ExecutionRecordRepository,
  PausedExecutionRepository,
  BaseCheckpointSaver,
  ExecutionLeaseRepository,
  ChildExecutionQueueRepository,
];

const IN_MEMORY_ROOT_QUEUE: AssemblyWarning = {
  code: "application.in-memory-root-queue",
  message:
    "in-memory root queue: other stores are durable, but RootExecutionQueueRepository is the built-in in-memory one — app.enqueue answers 202 for a root that only this process holds: another instance never claims it and a restart loses it — use a database driver that provides the root queue (SqliteDriver, or a satellite that lists it), or list your own RootExecutionQueueRepository",
};

const IN_MEMORY_EXECUTION_STREAM: AssemblyWarning = {
  code: "application.in-memory-execution-stream",
  message:
    "in-memory execution stream: retention.executionStream records the streams, but ExecutionStreamRepository is the built-in in-memory one while other stores are durable — another instance cannot serve a stream it did not record and a restart loses them — use a database driver that provides it, or list your own ExecutionStreamRepository",
};

const isDurable = (choices: readonly ImplementationChoice[]): boolean =>
  choices.some(
    ({ contract }) => EXECUTION_CONTRACTS.includes(contract) && !isInMemory(choices, contract),
  );

/** The in-memory root queue and execution stream warnings — left to the defaults or listed by name — of an application whose executions are durable. */
export function inMemoryQueueWarningsOf(
  choices: readonly ImplementationChoice[],
  recordsStreams: boolean,
): readonly AssemblyWarning[] {
  if (!isDurable(choices)) return [];
  return [
    ...(isInMemory(choices, RootExecutionQueueRepository) ? [IN_MEMORY_ROOT_QUEUE] : []),
    ...(recordsStreams && isInMemory(choices, ExecutionStreamRepository)
      ? [IN_MEMORY_EXECUTION_STREAM]
      : []),
  ];
}
