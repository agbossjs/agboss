import { AGBossError } from "../core/errors.js";
import {
  ErasureKind,
  type ErasureScope,
  type ScopedTree,
} from "../infrastructure/execution-erasure.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { EraseSelection } from "./erase-types.js";

/** The scope of an erasure request, and the trees and keys it reaches (#1471, ADR-0037). */

export class ErasureError extends AGBossError {
  static override readonly code: string = "erasure.refused";
}

export const SAMPLE = 100;
const PAGE = 500;

/** The scope a selection names (`tenantId` defaults to `"default"`); a key that is no text is refused. */
export function scopeOf(selection: EraseSelection): ErasureScope {
  const tenantId = selection.tenantId ?? "default";
  const { ownerId, threadId }: { ownerId?: string; threadId?: string } = selection;
  if (ownerId !== undefined && threadId !== undefined)
    throw new ErasureError("erase an owner or a thread, not both: they are two selectors");
  for (const [name, value] of Object.entries({ tenantId, ownerId, threadId }))
    if (value !== undefined && (typeof value !== "string" || value === ""))
      throw new ErasureError(`${name} is a non-empty text`);
  if (ownerId !== undefined) return { kind: ErasureKind.Owner, tenantId, ownerId };
  if (threadId !== undefined) return { kind: ErasureKind.Thread, tenantId, threadId };
  return { kind: ErasureKind.Tenant, tenantId };
}

export const selectorText = (scope: ErasureScope): string =>
  scope.kind === ErasureKind.Owner
    ? `--tenant ${scope.tenantId} --owner ${scope.ownerId}`
    : scope.kind === ErasureKind.Thread
      ? `--tenant ${scope.tenantId} --thread ${scope.threadId}`
      : `--tenant ${scope.tenantId}`;

/** Every tree of the scope, a page at a time. */
export async function* treesOf(
  leases: ExecutionLeaseRepository,
  scope: ErasureScope,
): AsyncGenerator<readonly ScopedTree[]> {
  let after: string | undefined;
  do {
    const page = await leases.treesOfScope(scope, { after, limit: PAGE });
    yield page.items;
    after = page.next;
  } while (after !== undefined);
}

/** The roots and threads of the scope's trees, paged from the fence rows. */
export async function keysOf(
  leases: ExecutionLeaseRepository,
  scope: ErasureScope,
): Promise<{ readonly roots: string[]; readonly threads: string[] }> {
  const roots: string[] = [];
  const threads = new Set<string>(scope.kind === ErasureKind.Thread ? [scope.threadId] : []);
  for await (const page of treesOf(leases, scope))
    for (const tree of page) {
      roots.push(tree.rootExecutionId);
      if (tree.threadId !== undefined) threads.add(tree.threadId);
    }
  return { roots, threads: [...threads] };
}

export interface Census {
  total: number;
  readonly executions: string[];
  readonly threads: Set<string>;
}

export async function census(
  leases: ExecutionLeaseRepository,
  scope: ErasureScope,
): Promise<Census> {
  const found: Census = { total: 0, executions: [], threads: new Set() };
  for await (const page of treesOf(leases, scope))
    for (const tree of page) {
      found.total += 1;
      if (found.executions.length < SAMPLE) found.executions.push(tree.rootExecutionId);
      if (tree.threadId !== undefined) found.threads.add(tree.threadId);
    }
  return found;
}
