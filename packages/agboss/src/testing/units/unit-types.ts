import type { CostReport } from "../../finops/usage.js";
import type { TestEnvOverrides } from "../../application/env-overrides.js";
import type { Milliseconds } from "../../units/index.js";
import type { VirtualClock } from "../clock.js";
import type { TurnFor } from "../script-types.js";
import type { TenantValues } from "../../flow/context/context-values.js";
import type { ServiceEntry } from "../../components/injection.js";
import type { ExecutionContext } from "../../flow/context/execution-context.js";
import type { TenantContext } from "../../flow/context/tenant-context.js";
import type { TestContextOptions } from "../execution-context.js";

/**
 * What every unit runner of `@agboss/core/testing` takes (#262 S55, S62, S89): the component is created
 * by a container of its own — its `deps` resolved, the `services` in place of the real ones — on an
 * application context with `environment` and a `VirtualClock`; its calls run for the tenant and with
 * the execution values given — `tenantContext` / `tenant`, `executionContext` / `execution`, as
 * `testExecutionContext` takes them, checked by the classes' field decorators — else the default
 * tenant.
 */
export interface UnitOptions<
  TExecution extends ExecutionContext = ExecutionContext,
  TTenant extends TenantContext = TenantContext,
> extends Omit<TestContextOptions<TExecution, TTenant>, "application"> {
  /**
   * What the unit's container creates or holds instead of the real ones (#1324): a fake class that
   * `extends` the real service or names its port (`@Injectable({ injectAs: SearchClient })`) —
   * `services: [FakeSearchClient]` — and values, `provide(API_URL, "http://fake")`.
   */
  readonly services?: readonly ServiceEntry[];
  /**
   * The `defineEnv` values the unit reads through `deps: [appEnv]` — only those (#644, #1324b):
   * `env: configureEnv(appEnv, { apiUrl: "http://fake" })`, never a variable of the process; the
   * keys left out resolve from the process, as in the application.
   */
  readonly env?: TestEnvOverrides;
  /**
   * Hosts the unit's calls may reach (`localhost` covers every loopback address); everything else is
   * blocked while a call runs — for this runner only, so tests running at once never share hosts.
   */
  readonly allowNetwork?: readonly string[];
  /** Who the unit's calls are made for (`CallOptions.owner`): what a `RagScope.Owner` source reads. */
  readonly ownerId?: string;
}

/**
 * The scripted answers of a component's model, one turn per model call, in order — typed like
 * `mockModel(X).thenReturn(…)` (a model router's `routeTo(…)` by its `Route<R>`).
 */
export type UnitModelScript<TSelf = unknown> = TurnFor<TSelf> | readonly TurnFor<TSelf>[];

/** A unit runner's options for a component that calls a model (a judge, a router, an arbiter, …). */
export interface UnitModelOptions<
  TSelf = unknown,
  TExecution extends ExecutionContext = ExecutionContext,
  TTenant extends TenantContext = TenantContext,
> extends UnitOptions<TExecution, TTenant> {
  /** Its model's answers: `decideWith({ grounded: 0.9 })`, `replyWith("PASS")`, `routeTo(X)`. */
  readonly model?: UnitModelScript<TSelf>;
}

/** What one call of a unit runner takes besides its input. */
export interface UnitCallOptions {
  /**
   * The tenant this call runs for (`ContextValues` of the runner's `tenantContext`), over the
   * runner's own: one runner declared once in a `describe` serves a case per tenant. The fence lease
   * of its fenced effects stays the runner's.
   */
  readonly tenant?: (TenantValues & Readonly<Record<string, unknown>>) | undefined;
  /** The execution-context values of this call (`ContextValues` of the runner's `executionContext`), over the runner's own. */
  readonly execution?: Readonly<Record<string, unknown>> | undefined;
  /** Who this call is made for (`executionContext.ownerId`), over the runner's `ownerId`. */
  readonly ownerId?: string | undefined;
  /**
   * The answers of the component's model for this call, queued after those of the runner's
   * `model` — for a component that calls one (a judge, a router, a guardrail, a compaction, …); any
   * other is a `TestSetupError`. A turn nothing used fails the test.
   */
  readonly model?: UnitModelScript | undefined;
  /**
   * The call's `executionContext.signal` aborts after this long on the runner's clock (a tool:
   * its own `timeout` when not given); the call then rejects with the timeout.
   */
  readonly timeout?: Milliseconds;
}

/** What one call of a unit runner gives: the component's output and what the call cost. */
export interface UnitRun<TOutput> {
  readonly output: TOutput;
  /** Its model calls and the services it recorded (`SpendRecorder`), as an execution reports them. */
  readonly spend: CostReport;
}

/** What every unit runner shows besides its calls: the clock its timeouts and waits run on. */
export interface UnitClock {
  /** `await runSearch.clock.advance(seconds(31))`: a timeout or a `waitFor(…)` without real waiting. */
  readonly clock: VirtualClock;
}
