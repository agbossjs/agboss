import type { ApplicationContext } from "./application-context.js";

/**
 * The tenant level (#261): the organization an execution works for — `tenantId`, its `weight` in
 * the model providers' queues (#266 S60) and the project's own fields. The project extends it by
 * subclassing, with DTO field decorators, and declares the subclass once in
 * `@Application({ tenantContext })`. The values come per execution (`app.execute(…, { tenant })`),
 * validated, frozen and inherited by child executions; the project never creates one with `new`.
 */

/** The tenant of an application that passes none: a single-tenant application has one. */
export const DEFAULT_TENANT_ID = "default";

/** A tenant's weight when none is given: one share of a provider's slots per round (#266 S60). */
export const DEFAULT_TENANT_WEIGHT = 1;

/** The greatest `weight` a tenant may have (#1616): the values of `app.execute(…, { tenant })` are refused above it. */
export const MAX_TENANT_WEIGHT = 1000;

/**
 * The organization of the current execution: the type and the DI token (`deps: [TenantContext]`,
 * or the project's subclass). The injected object reads the current execution on every access; a
 * read outside an execution throws `ExecutionContextUnavailableError`.
 */
export abstract class TenantContext {
  // `declare`: the framework sets them on its own instance; a subclass adds its fields only
  /** The organization; `"default"` when the execution names none. */
  declare readonly tenantId: string;
  /**
   * A whole number from 1 to 1000, default 1 (anything else is refused when the execution starts): under `TenantWeighted`, its share of
   * a provider's slots (`rateLimitPolicy`) and of the queued executions the workers claim (`queueFairness`).
   */
  declare readonly weight: number;
  /** The application the tenant's execution runs in: the one `ApplicationContext` of the instance. */
  declare readonly application: ApplicationContext;
}
