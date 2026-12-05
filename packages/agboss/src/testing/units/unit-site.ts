import { type Container } from "../../components/container/container.js";
import type { Class } from "../../components/injection.js";
import { unitContainer, type UnitContainerExtras } from "./unit-container.js";
import { CostReport, type UsageRecord } from "../../finops/usage.js";
import { applicationContextOf } from "../../flow/context/application-context.js";
import { ExecutionContext } from "../../flow/context/execution-context.js";
import { runInFrame, type FrameSpec } from "../../flow/context/frame.js";
import { TEST_IDEMPOTENCY_KEY } from "../../application/idempotency-key.js";
import { tenantOfExecution, type RuntimeContexts } from "../../flow/context/runtime-contexts.js";
import {
  executionFieldsOf,
  tenantFieldsOf,
  type ContextFields,
  type TenantFields,
} from "../../flow/context/context-values.js";
import { TenantContext } from "../../flow/context/tenant-context.js";
import { timeoutError, timeoutOn } from "../../infrastructure/clock.js";
import type { ModelGateway } from "../../llm/gateway.js";
import type { Clock } from "../../infrastructure/clock.js";
import type { Milliseconds } from "../../units/index.js";
import { VirtualClock } from "../clock.js";
import { asError, TestSetupError } from "../errors.js";
import { testStepOf, testWorkflowOf } from "../execution-context.js";
import { ScriptBook, type ModelScript } from "../script-book.js";
import type { TurnFor } from "../script-types.js";
import { createScriptedGateway } from "../scripted-gateway.js";
import type { UnitCallOptions, UnitModelScript, UnitOptions, UnitRun } from "./unit-types.js";
import { testNetworkPolicy, withBlockedNetwork, type NetworkPolicy } from "../network-guard.js";
import { testFenceLeaseOf } from "../fence.js";
import { UnitFencedEffects } from "./unit-fenced-effects.js";
import type { FrameLease } from "../../flow/context/frame.js";

/**
 * What a unit runner runs a component on (#262 S55, S62): its own container (the component's
 * `deps`, the `overrides`, the core values — the live `ExecutionContext`, `SpendRecorder`,
 * the injected judge model, the runner's `Clock`), an application context of the test environment, the
 * scripted models of a test, and one frame per call: a step of the component in the execution
 * `test-execution` of the default tenant, with the call's signal (its timeout on the clock).
 */

/** The step a call runs as: its component and name, its cost caller, its tool call id. */
export interface UnitFrame {
  readonly component: Class;
  /** The cost caller of what the call records (`tool:<name>`, `action:<name>`, …). */
  readonly caller: string;
  readonly callId?: string;
  /** Aborts the call's signal after this long; `reason` is what it aborts with. */
  readonly timeout?: { readonly delay: Milliseconds; readonly reason: () => Error };
  /** What the call overrides of its runner's contexts and model (`UnitCallOptions`). */
  readonly over?: Pick<UnitCallOptions, "tenant" | "execution" | "ownerId" | "model">;
}

/** One call's work: what it gives, the spend it records itself (model calls), the call's signal. */
export type UnitWork<TOutput> = (call: UnitCall) => Promise<TOutput>;

/** What a call's work gets. */
export interface UnitCall {
  readonly signal: AbortSignal;
  /** Where a runner records the spend of the models it calls for the component. */
  readonly spent: UsageRecord[];
}

const UNIT_EXECUTION = "test-execution";

/**
 * A call's options as its frame's: its `timeout` (the signal aborts with a `TimeoutError`; none =
 * never) and what it overrides of its runner's tenant, execution values, owner and model.
 */
export const callFrameOf = (call: UnitCallOptions): Pick<UnitFrame, "timeout" | "over"> => ({
  ...(call.timeout === undefined ? {} : { timeout: { delay: call.timeout, reason: timeoutError } }),
  over: {
    tenant: call.tenant,
    execution: call.execution,
    ownerId: call.ownerId,
    model: call.model,
  },
});

/** The application context of a unit test: `test-application` on the `test` profile. */
function unitContexts(clock: Clock, options: UnitOptions): RuntimeContexts {
  const application = applicationContextOf({
    name: "test-application",
    version: "0.0.0",
    instanceId: "test-instance",
    startedAt: clock.now(),
    profiles: ["test"],
  });
  return {
    application,
    tenantContext: options.tenantContext ?? TenantContext,
    executionContext: options.executionContext ?? ExecutionContext,
  };
}

/** One turn or a list of them, as the list. */
const turnsOf = <TSelf>(model: UnitModelScript<TSelf>): readonly TurnFor<TSelf>[] =>
  isTurnList(model) ? model : [model];

const isTurnList = <TSelf>(model: UnitModelScript<TSelf>): model is readonly TurnFor<TSelf>[] =>
  Array.isArray(model);

/** Rejects when the signal aborts, even if the work ignores it (as a tool call does, #280 S45). */
function untilAborted<TValue>(work: Promise<TValue>, signal: AbortSignal): Promise<TValue> {
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => {
      reject(asError(signal.reason));
    });
    work.then(resolve, reject);
  });
}

export class UnitSite {
  readonly clock = new VirtualClock();
  readonly book = new ScriptBook();
  readonly contexts: RuntimeContexts;
  readonly container: Container;
  /** The tenant's and the execution's values, validated once, as `app.execute` validates them. */
  readonly #tenant: TenantFields;
  readonly #execution: ContextFields;
  /** The lease its calls fence with (#471): held, token 1, unless the options say otherwise. */
  readonly #lease: FrameLease;
  /** The runner's lease in the lease store of every fenced-effect store it creates (#500). */
  readonly #fencedEffects: UnitFencedEffects;
  #gateway: ModelGateway | undefined;
  /** Who the unit's calls are made for (`ownerId`); default none. */
  readonly #ownerId: string | undefined;
  /** The keys of the models the runner's component calls (its cost callers): a call's `model` goes to the one. */
  readonly #modelKeys = new Set<string>();
  /** The hosts its calls may reach: none but the options' `allowNetwork`; a blocked call fails the test. */
  readonly #network: NetworkPolicy;

  constructor(options: UnitOptions, extra: UnitContainerExtras = {}) {
    this.contexts = unitContexts(this.clock, options);
    this.#tenant = tenantFieldsOf(this.contexts.tenantContext, options.tenant);
    this.#execution = executionFieldsOf(this.contexts.executionContext, options.execution);
    this.#lease = testFenceLeaseOf(options.fence ?? {}, {
      tenantId: this.#tenant.tenantId,
      executionId: UNIT_EXECUTION,
      clock: this.clock,
    });
    this.#fencedEffects = new UnitFencedEffects(this.#lease, options.fence ?? {}, this.clock);
    this.#ownerId = options.ownerId;
    this.#network = testNetworkPolicy(options.allowNetwork, this.book);
    this.container = unitContainer(
      this.clock,
      this.contexts,
      options,
      this.#fencedEffects,
      () => this.gateway,
      extra,
    );
  }

  /** The component's instance (its `deps` resolved, `overrides` applied). */
  instanceOf(component: Class): unknown {
    return this.container.get(component);
  }

  /** The scripted model gateway of the runner: every model answers from its script. */
  get gateway(): ModelGateway {
    return (this.#gateway ??= createScriptedGateway(this.book, this.clock));
  }

  /** Scripts the model whose calls are keyed `key` (its cost caller), named `label` in messages. */
  scriptModel<TSelf>(key: string, label: string, model: UnitModelScript<TSelf> | undefined): void {
    this.book.name(key, label);
    this.#modelKeys.add(key);
    if (model === undefined) return;
    const script: ModelScript = this.book.scriptOf(key);
    const typed: ModelScript<TSelf> = script;
    typed.thenReturn(...turnsOf(model));
  }

  /** Runs one call in its frame; a failure the scripts reported wins over what the call threw. */
  run<TOutput>(frame: UnitFrame, work: UnitWork<TOutput>): Promise<UnitRun<TOutput>> {
    // the call's network is its runner's alone: a test running beside it allows its own hosts
    return withBlockedNetwork(this.#network, () => this.#run(frame, work));
  }

  async #run<TOutput>(frame: UnitFrame, work: UnitWork<TOutput>): Promise<UnitRun<TOutput>> {
    const spent: UsageRecord[] = [];
    const timeout =
      frame.timeout && timeoutOn(this.clock, frame.timeout.delay, frame.timeout.reason);
    const signal = timeout?.signal ?? new AbortController().signal;
    const reportUsage = (record: UsageRecord): void => {
      spent.push({ ...record, caller: frame.caller });
    };
    this.#scriptCallModel(frame.over?.model);
    const spec = { ...this.#frameOf(frame, signal), services: { reportUsage } };
    await this.#fencedEffects.hold(this.container);
    try {
      const output = await runInFrame(spec, () => untilAborted(work({ signal, spent }), signal));
      const failure = this.book.takeFailure();
      if (failure !== undefined) throw failure;
      return { output, spend: CostReport.fromUsage(spent) };
    } catch (error) {
      throw this.book.takeFailure() ?? error;
    } finally {
      timeout?.release();
    }
  }

  /** The turns a call brings for the component's model, queued after the runner's. */
  #scriptCallModel(model: UnitModelScript | undefined): void {
    if (model === undefined) return;
    const [key, ...others] = this.#modelKeys;
    if (key === undefined || others.length > 0)
      throw new TestSetupError({
        message:
          key === undefined
            ? "a call's model: the component calls no model"
            : "a call's model: the component calls more than one model — script them with the runner's own options",
      });
    this.scriptModel(key, this.book.labelOf(key), model);
  }

  #frameOf(frame: UnitFrame, signal: AbortSignal): FrameSpec {
    const workflow = testWorkflowOf();
    const over = frame.over;
    const tenant =
      over?.tenant === undefined
        ? this.#tenant
        : tenantFieldsOf(this.contexts.tenantContext, over.tenant);
    const values =
      over?.execution === undefined
        ? this.#execution
        : executionFieldsOf(this.contexts.executionContext, over.execution);
    return {
      execution: Object.freeze({
        executionId: UNIT_EXECUTION,
        threadId: UNIT_EXECUTION,
        ownerId: over?.ownerId ?? this.#ownerId,
        signal,
        workflow,
        tenant: tenantOfExecution(this.contexts, tenant),
        values,
        lease: this.#lease,
        // a business key's fingerprint under the test's idempotency key (#825), as testWith gives it
        fingerprintKeys: UNIT_FINGERPRINT_KEYS,
      }),
      step: testStepOf(UNIT_EXECUTION, {
        component: frame.component,
        ...(frame.callId === undefined ? {} : { callId: frame.callId }),
      }),
    };
  }
}

/** The idempotency keys of a unit runner's steps (#825): the test key, no rotation. */
const UNIT_FINGERPRINT_KEYS = Object.freeze({ current: TEST_IDEMPOTENCY_KEY });
