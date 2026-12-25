import { expect } from "vitest";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../infrastructure/execution-lease.repository.js";
import { UndoScope, type UndoLease, type UndoState } from "../../infrastructure/execution-undo.js";
import { seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";

/** What the cases of a tree's undos share: the tree, three undos, and who asks. */

export type Instances = ContractInstances<ExecutionLeaseRepository>;
export type Case = ContractCase<ExecutionLeaseRepository>;

export const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;
export const CHILD = "child-1";
const LEASE = seconds(30);
export const WHOLE = { undoId: "a".repeat(64), scope: UndoScope.Tree } as const;
export const PART = { undoId: "b".repeat(64), scope: UndoScope.Part } as const;
export const OTHER = { undoId: "c".repeat(64), scope: UndoScope.Part } as const;

export const callerOf = (lease: ExecutionLease): UndoLease => ({
  leaseExecutionId: lease.rootExecutionId,
  token: lease.token,
  holderInstanceId: lease.holderInstanceId,
});

/** The lease of an execution, as the caller of an undo names it. */
export async function takenBy(
  store: ExecutionLeaseRepository,
  executionId: string = TREE.rootExecutionId,
): Promise<ExecutionLease> {
  const lease = await store.acquire(TREE.tenantId, executionId, LEASE);
  if (lease === undefined) throw new Error(`the lease of ${executionId} is not free`);
  return lease;
}

/** What the row must hold: its undos by id with their state, and the held stop. */
export async function marked(
  store: ExecutionLeaseRepository,
  undos: Readonly<Record<string, UndoState>>,
  isHeldStop = false,
): Promise<void> {
  const marks = await store.markedOf(TREE);
  const states = (marks.undos ?? []).map((undo) => [undo.undoId, undo.state]);
  expect(Object.fromEntries(states)).toEqual(undos);
  expect(marks.undos === undefined).toBe(states.length === 0);
  expect(marks.isHeldStop).toBe(isHeldStop ? true : undefined);
}
