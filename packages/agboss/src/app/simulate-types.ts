import type { ServiceEffectClass } from "../components/service-effect.js";
import type { StepEffectClass } from "../components/step-effect.js";
import type { StepRecord } from "../flow/context/execution-context.js";
import type { ExecutionOptionsOf } from "../flow/generated-types.js";
import type { Class } from "../components/injection.js";
import type { ExecutionInputOf, ExecutionOutputOf } from "../flow/generated-types.js";
import type { ExecutionOutput } from "./execution-output.js";

/**
 * The types of a dry run (#1620, ADR-0046): what `app.simulate(Start, input, options?)` and
 * `app.execute(Start, input, { dryRun })` take and what they report. A dry run reads live
 * (`"reads"` services, `@Rag.retrieve`, models) and writes nothing: every write is answered at one of
 * four seams — `mocks`, a component's `simulate(input)`, an `Idempotency` `simulate` callback, or an
 * output synthesized from the component's output DTO — and listed in the `SimulationReport`.
 */

/** How the answer of one intercepted write was made. */
export type DryRunResolution =
  | "mock"
  | "component-simulate"
  | "idempotency-simulate"
  | "idempotency-replayed-in-run"
  | "schema-synthesized"
  /** The answer a kept execution's own call gave (#1621, a fork's `boundaryMode`). */
  | "replayed-call";

/** What a faked call would have done, as far as its server says. */
export type SimulatedEffect = "read" | "write" | "unknown";

/** The seam an intercepted write went through. */
export type SimulatedEffectKind =
  "tool" | "action" | "run-once" | "send-once" | "fenced" | "mcp" | "a2a" | "rag-write" | "channel";

/** One intercepted write: where, what it was called with (masked) and how it was answered. */
export interface SimulatedEffectEntry {
  readonly kind: SimulatedEffectKind;
  readonly step: StepRecord;
  readonly component: string;
  readonly declaredEffect?: StepEffectClass | ServiceEffectClass;
  readonly seamName?: string;
  readonly target?: string;
  readonly operation?: string;
  /**
   * What a synthesized MCP or A2A answer stood for (#1708): `"read"` / `"write"` from the tool's MCP `readOnlyHint`
   * (`"read"` when true, `"write"` when false), else `"unknown"` — an A2A call is always `"unknown"`. A label only:
   * it never changes what a dry run does.
   */
  readonly effect?: SimulatedEffect;
  readonly businessKey?: string;
  /** PII-masked input/request payload. */
  readonly input: unknown;
  /** PII-masked simulated output; omitted for void actions or channel notices. */
  readonly simulatedOutput?: unknown;
  readonly resolution: DryRunResolution;
  /** `true` when an unstubbed inner write unwound the step early (`DryRunInterceptedSignal`) and the step's OutputDto was synthesized. */
  readonly partialStep?: true;
  readonly recordedAt: string;
}

/** A pause a dry run reached: it waited for a person, nothing was sent. */
export interface SimulatedPauseEntry {
  readonly step: StepRecord;
  readonly target: string;
  readonly channel?: string;
  readonly autoApproved: boolean;
}

/** What a dry run did instead of writing. */
export interface SimulationReport {
  readonly dryRun: true;
  readonly effects: readonly SimulatedEffectEntry[];
  readonly wouldPause: readonly SimulatedPauseEntry[];
  readonly warnings: readonly string[];
  readonly summary: {
    readonly interceptedWrites: number;
    readonly synthesizedOutputs: number;
    readonly wouldPauseCount: number;
  };
}

/** A mock: the value itself, or a function of the call's input. */
export type DryRunMockValue<TIn = unknown, TOut = unknown> =
  TOut | ((input: TIn) => TOut | Promise<TOut>);

/** The caller's answers for writes, by component. */
export interface DryRunMocks {
  readonly tools?: Readonly<Record<string, DryRunMockValue>>;
  readonly actions?: Readonly<Record<string, DryRunMockValue>>;
  /** Keyed by `<a2a-agent-name>` (for `execute`/`send`) or `<a2a-agent-name>.<operation>`. */
  readonly a2a?: Readonly<Record<string, DryRunMockValue>>;
  /** Keyed by `<server>__<tool>`. */
  readonly mcp?: Readonly<Record<string, DryRunMockValue>>;
  /** Keyed by `Idempotency` `name`. */
  readonly idempotency?: Readonly<Record<string, DryRunMockValue>>;
}

/** What a dry run does at a pause. */
export type DryRunPausePolicy =
  "pause-ephemeral" | "auto-approve" | { readonly answers: Readonly<Record<string, unknown>> };

/** `dryRun`'s options. */
export interface DryRunOptions {
  /** Default `"synthesize"`. `"fail"` throws `SimulationError.UnstubbedWrite` on any write without `mocks` or `simulate`. */
  readonly onUnstubbedWrite?: "synthesize" | "fail";
  /** Default `"pause-ephemeral"`. */
  readonly pausePolicy?: DryRunPausePolicy;
  readonly mocks?: DryRunMocks;
}

/** What `app.simulate` takes besides the call options of `app.execute`. */
export type SimulateOptions = Omit<import("./types.js").ExecutionOptions, "dryRun"> & DryRunOptions;

/** The options argument of `app.simulate`: those of `app.execute` for the start, plus the dry run's. */
export type SimulateOptionsArgs<TInstance> = [
  options?: Omit<ExecutionOptionsOf<TInstance>, "dryRun"> & DryRunOptions,
];

/** The outcome of `app.simulate`: an execution's, with what the dry run intercepted. */
export type SimulatedExecutionOutput<TOutput = unknown> = ExecutionOutput<TOutput> & {
  readonly simulation: SimulationReport;
};

/** `app.simulate` (#1620): what `App` has of a dry run beside `execute(…, { dryRun })`. */
export interface SimulateCommands {
  /**
   * Runs the workflow of `start` as a dry run (#1620, ADR-0046): what `execute(…, { dryRun })` does,
   * with the dry run's options (`mocks`, `onUnstubbedWrite`, `pausePolicy`) beside the call's. No
   * external or durable write happens; `result.simulation` lists every write that was intercepted.
   */
  simulate<TStart extends Class>(
    start: TStart,
    input: ExecutionInputOf<InstanceType<TStart>>,
    ...options: SimulateOptionsArgs<InstanceType<TStart>>
  ): Promise<SimulatedExecutionOutput<ExecutionOutputOf<InstanceType<TStart>>>>;
}
