import { Idempotency } from "../../app/idempotency.js";
import type { IdempotencyRunOptions } from "../../app/idempotency-types.js";
import type { IdempotencySendOptions } from "../../app/outbound-call-types.js";
import { OutboundRecovery, type LookupRecovery } from "../../app/outbound-recovery.js";
import { liveExecutionContextOf } from "../../flow/context/live-context.js";
import { OutboundCallRepository } from "../../infrastructure/outbound-call.repository.js";
import { holdMethods } from "../holds/held-call.js";
import { OUTBOUND_CALL_METHODS } from "../holds/store-points.js";
import type { DiscoveredSeam } from "./chaos-report.js";
import { SeamGate, type ArmedSeam } from "./seam-gate.js";

/**
 * The `Idempotency` calls of one run, seen from inside (#1623, internal): each call's arrival by
 * instance, name and occurrence, how often its `execute`, `send` and `reconcile` ran, and the gate
 * that holds the primary at the armed seam. Installed on the instances a test's containers create
 * (`EnvironmentHooks.onCreate`): the container's `Idempotency` gets wrapped methods, its outbound-call
 * store the hold points of a private state.
 */

/** How often each callback of a seam's name ran, over both instances. */
export interface SeamCounts {
  executes: number;
  sends: number;
  reconciles: number;
  /** A lookup recovery: a second `send` is a duplicate (a replayed key is the provider's to dedupe). */
  isLookup: boolean;
}

interface AnyIdempotency {
  runOnce(options: IdempotencyRunOptions<unknown, unknown>): Promise<unknown>;
  sendOnce(options: IdempotencySendOptions<unknown, unknown>): Promise<unknown>;
}

/** The instance a call is made on (`instance-1` is the primary). */
const instanceOfCall = (): string =>
  liveExecutionContextOf(undefined, "verifyCrashRecovery").tenant.application.instanceId;

export class SeamInterceptor {
  /** The primary's arrivals, in order: what the clean run discovers. */
  readonly discovered: DiscoveredSeam[] = [];
  readonly counts = new Map<string, SeamCounts>();
  readonly gate = new SeamGate();
  readonly #arrivals = new Map<string, number>();

  /** `instanceOf` tells the instance a call is made on: by default its execution's. */
  constructor(
    private readonly primary: string,
    private readonly instanceOf: () => string = instanceOfCall,
  ) {}

  /** The look at each instance a container creates. */
  patch(instance: unknown): void {
    if (instance instanceof Idempotency) this.#wrap(instance);
    else if (instance instanceof OutboundCallRepository)
      holdMethods(instance, OUTBOUND_CALL_METHODS, this.gate.state);
  }

  /** Holds the primary at `armed` from now on. */
  arm(armed: ArmedSeam): void {
    this.gate.arm(armed);
  }

  #countsOf(name: string): SeamCounts {
    const existing = this.counts.get(name);
    if (existing !== undefined) return existing;
    const created = { executes: 0, sends: 0, reconciles: 0, isLookup: false };
    this.counts.set(name, created);
    return created;
  }

  /** The seam a call is: its arrival on its instance; the primary's are discovered. */
  #arrive(
    kind: DiscoveredSeam["kind"],
    name: string,
  ): { seam: DiscoveredSeam; isPrimary: boolean } {
    const instance = this.instanceOf();
    const key = `${instance}|${kind}|${name}`;
    const occurrence = (this.#arrivals.get(key) ?? 0) + 1;
    this.#arrivals.set(key, occurrence);
    const seam = { kind, name, occurrence };
    const isPrimary = instance === this.primary;
    if (isPrimary) this.discovered.push(seam);
    return { seam, isPrimary };
  }

  #wrap(idempotency: AnyIdempotency): void {
    const runOnce = idempotency.runOnce.bind(idempotency);
    const sendOnce = idempotency.sendOnce.bind(idempotency);
    idempotency.runOnce = async (options) => {
      const { seam, isPrimary } = this.#arrive("runOnce", options.name);
      const counts = this.#countsOf(options.name);
      const { execute } = options;
      const outcome = await runOnce({
        ...options,
        execute: () => {
          counts.executes += 1;
          return execute();
        },
      });
      // after the effect committed, before the step goes on to its checkpoint
      if (isPrimary) await this.gate.afterFencedWrite(seam);
      return outcome;
    };
    idempotency.sendOnce = async (options) => {
      const { seam, isPrimary } = this.#arrive("sendOnce", options.name);
      if (isPrimary) this.gate.beforeSend(seam);
      return sendOnce(this.#counted(options));
    };
  }

  /** `options` with its `send` and `reconcile` counted. */
  #counted(
    options: IdempotencySendOptions<unknown, unknown>,
  ): IdempotencySendOptions<unknown, unknown> {
    const counts = this.#countsOf(options.name);
    const { send, recovery } = options;
    return {
      ...options,
      recovery: countedRecovery(recovery, counts),
      send: (call) => {
        counts.sends += 1;
        return send(call);
      },
    };
  }
}

/** A lookup recovery with its `reconcile` counted (a replay recovery has none). */
function countedRecovery(
  recovery: OutboundRecovery<unknown>,
  counts: SeamCounts,
): OutboundRecovery<unknown> {
  if (recovery.kind === "replay-within") return recovery;
  counts.isLookup = true;
  const reconcile: LookupRecovery<unknown>["reconcile"] = (lookup) => {
    counts.reconciles += 1;
    return recovery.reconcile(lookup);
  };
  return recovery.keyTtl === undefined
    ? OutboundRecovery.permanentLookup(reconcile)
    : OutboundRecovery.lookupWithin(recovery.keyTtl, reconcile);
}
