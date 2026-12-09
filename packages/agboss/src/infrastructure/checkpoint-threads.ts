import { CHILD_THREAD_SEPARATOR } from "../core/child-thread-separator.js";

/**
 * The checkpoint threads of one execution tree (#1321d). A child execution runs on its own thread,
 * `<parentThreadId>/child/<executionId>` (ADR-0022), at any depth; the root's thread is its
 * execution id. Removing a tree's checkpoints (`deleteThread(rootExecutionId)`) removes the threads
 * whose stored root is that id and no other: a thread whose id merely starts with the root's
 * (`<id>x`, `<id>0/child/…`) is another tree's.
 */

export { CHILD_THREAD_SEPARATOR };

/**
 * The configurable key that names a checkpoint thread's tree: the root execution id, written with
 * every checkpoint and every pending write of the tree's threads. A saver deletes a tree by it
 * (`deleteThread(rootExecutionId)`), never by a range of thread ids (#1321d).
 */
export const ROOT_EXECUTION_ID_KEY = "root_execution_id";

/**
 * The root execution id a checkpoint's config names: `configurable.root_execution_id`, else the
 * thread id's first segment (an id never holds the separator, `KeyTextRule.ReservedSeparator`).
 */
export function rootExecutionIdOf(
  configurable: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const named: unknown = configurable?.[ROOT_EXECUTION_ID_KEY];
  if (typeof named === "string" && named !== "") return named;
  const thread: unknown = configurable?.thread_id;
  if (typeof thread !== "string") return undefined;
  const [first = ""] = thread.split(CHILD_THREAD_SEPARATOR, 1);
  return first === "" ? thread : first;
}

/** The child thread `<parentThreadId>/child/<executionId>`. */
export const childThreadOf = (parentThreadId: string, executionId: string): string =>
  `${parentThreadId}${CHILD_THREAD_SEPARATOR}${executionId}`;

/**
 * The tenant a checkpoint config names (Decision 141): none → `undefined` (the default tenant), a non-empty text → it, and
 * one that is present but empty or no text fails closed — never read as the default tenant.
 */
export function tenantIdOf(
  configurable: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const tenant: unknown = configurable?.tenant_id;
  if (tenant === undefined) return undefined;
  if (typeof tenant === "string" && tenant !== "") return tenant;
  throw new TypeError("a checkpoint config's configurable.tenant_id must be a non-empty string");
}

/**
 * The tenant a run's own config names, which it must: a run's config is made with its tenant (`runConfig`), and one
 * that names none would read under "default" in a tenant-scoped saver — it fails closed instead.
 */
export function runTenantIdOf(configurable: Readonly<Record<string, unknown>> | undefined): string {
  const tenant = tenantIdOf(configurable);
  if (tenant === undefined)
    throw new TypeError("a run's checkpoint config must name its configurable.tenant_id");
  return tenant;
}

/** The tenant and root a config names, as the keys a returned config carries on (absent ones are not added). */
export function tenantAndRootOf(
  configurable: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> {
  const tenant = tenantIdOf(configurable);
  const root: unknown = configurable?.[ROOT_EXECUTION_ID_KEY];
  return {
    ...(tenant === undefined ? {} : { tenant_id: tenant }),
    ...(typeof root === "string" && root !== "" ? { [ROOT_EXECUTION_ID_KEY]: root } : {}),
  };
}
