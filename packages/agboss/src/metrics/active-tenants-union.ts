import type { ChildExecutionQueueRepository } from "../infrastructure/child-execution-queue.repository.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";

/** Defaults for bounded paged active-tenant union across split backends (#1616). */
export const DEFAULT_ACTIVE_TENANTS_PAGE_SIZE = 500;
export const DEFAULT_ACTIVE_TENANTS_MAX_TENANTS = 10_000;

type ListActiveTenants = NonNullable<RootExecutionQueueRepository["listActiveTenants"]>;

async function scanTenantsSide(
  list: ListActiveTenants,
  union: Set<string>,
  bounds: { readonly pageSize: number; readonly maxTenants: number },
): Promise<boolean> {
  let after: string | undefined;
  let scanned = 0;
  while (scanned < bounds.maxTenants) {
    const remaining = bounds.maxTenants - scanned;
    const limit = Math.min(bounds.pageSize, remaining);
    const page = await list(after === undefined ? { limit } : { limit, after });
    if (page.items.length === 0) return false;
    for (const tenantId of page.items.slice(0, remaining)) {
      if (union.size >= bounds.maxTenants && !union.has(tenantId)) return true;
      union.add(tenantId);
    }
    scanned += Math.min(page.items.length, remaining);
    if (page.items.length > remaining) return true;
    if (page.nextCursor === undefined) return false;
    after = page.nextCursor;
  }
  return true;
}

async function maxTenantCountOf(
  rootQueue: Pick<RootExecutionQueueRepository, "countActiveTenants">,
  childQueue: Pick<ChildExecutionQueueRepository, "countActiveTenants">,
): Promise<number> {
  const counts = await Promise.all([
    rootQueue.countActiveTenants?.(),
    childQueue.countActiveTenants?.(),
  ]);
  return Math.max(0, ...counts.filter((c) => c !== undefined));
}

/** Computes the bounded paged union of active tenants across two split queue backends (#1616). */
export async function unionActiveTenants(
  rootQueue: Pick<RootExecutionQueueRepository, "countActiveTenants" | "listActiveTenants">,
  childQueue: Pick<ChildExecutionQueueRepository, "countActiveTenants" | "listActiveTenants">,
  bounds: { readonly pageSize: number; readonly maxTenants: number },
): Promise<{ readonly count: number; readonly isTruncated: boolean }> {
  const listRoots = rootQueue.listActiveTenants;
  const listChildren = childQueue.listActiveTenants;
  if (listRoots === undefined || listChildren === undefined) {
    return { count: await maxTenantCountOf(rootQueue, childQueue), isTruncated: false };
  }
  const union = new Set<string>();
  const isTruncated =
    (await scanTenantsSide(listRoots.bind(rootQueue), union, bounds)) ||
    (await scanTenantsSide(listChildren.bind(childQueue), union, bounds));
  if (!isTruncated) return { count: union.size, isTruncated: false };
  const fallback = await maxTenantCountOf(rootQueue, childQueue);
  return { count: Math.max(union.size, fallback), isTruncated: true };
}
