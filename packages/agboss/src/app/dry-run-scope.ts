import { inTenant } from "../flow/context/tenant-scope.js";
import type { Class } from "../components/injection.js";
import { currentFrame } from "../flow/context/frame.js";
import type { StepRecord } from "../flow/context/execution-context.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import { dryRuns } from "./component-scope.js";
import { SimulationError } from "../core/error-families/simulation-errors.js";
import type {
  DryRunMocks,
  DryRunMockValue,
  DryRunOptions,
  DryRunPausePolicy,
  DryRunResolution,
  SimulatedEffectEntry,
  SimulatedEffectKind,
  SimulatedPauseEntry,
  SimulationReport,
} from "./simulate-types.js";

/**
 * The scope of one dry run (#1620, ADR-0046): an `AsyncLocalStorage` entered around the whole
 * execution, so it reaches parallel branches and child workflows. Everything a dry run intercepts
 * is written here; nothing is written to a durable store (`dry-run-stores.ts` routes the stores).
 */

/** A dry run's options with their defaults. */
export interface ResolvedDryRun {
  readonly onUnstubbedWrite: "synthesize" | "fail";
  readonly pausePolicy: DryRunPausePolicy;
  readonly mocks: DryRunMocks;
}

/** `dryRun: true | {…}` as the options it stands for. */
export function resolvedDryRun(dryRun: boolean | DryRunOptions | undefined): ResolvedDryRun {
  const options: DryRunOptions = typeof dryRun === "object" ? dryRun : {};
  return {
    onUnstubbedWrite: options.onUnstubbedWrite ?? "synthesize",
    pausePolicy: options.pausePolicy ?? "pause-ephemeral",
    mocks: options.mocks ?? {},
  };
}

const NOT_IN_A_STEP = "a dry run records a write inside a step";

/** The step the code is in: a write is recorded where a step makes it. */
export function currentStep(): StepRecord {
  const frame = currentFrame();
  if (frame === undefined) throw new TypeError(NOT_IN_A_STEP);
  return frame.step;
}

/** `value` without the properties that are `undefined`. */
export const definedOf = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(Object.entries(value).filter(([, one]) => one !== undefined)) as Partial<T>;

/** An entry as it is recorded, before its payloads are masked. */
export interface PendingEffect extends Omit<
  SimulatedEffectEntry,
  "input" | "simulatedOutput" | "partialStep"
> {
  input: unknown;
  simulatedOutput?: unknown;
  hasOutput: boolean;
  partialStep?: true;
  readonly mask: ObservabilityMask | undefined;
  /** Whose data the payloads are. */
  readonly tenantId: string;
}

/** What a recorded effect is made of, besides its payloads. */
export type EffectFacts = Pick<SimulatedEffectEntry, "kind" | "component" | "resolution"> &
  Partial<
    Pick<
      SimulatedEffectEntry,
      "declaredEffect" | "seamName" | "target" | "operation" | "businessKey" | "effect"
    >
  > & { readonly input: unknown; readonly output?: unknown; readonly hasOutput?: boolean };

/**
 * What a write unwinds with when nothing could answer it (#1620): thrown at the write, caught by
 * the `@Tool` or `@Action` around it, which answers with a value synthesized from its output DTO.
 * It is no failure: nothing in a step's code (a `catch`) is meant to swallow it, and the step
 * runners rethrow it past `onError` paths.
 */
export class DryRunInterceptedSignal extends Error {
  constructor(readonly entry: PendingEffect) {
    super(
      `dry run: ${entry.component} reached ${entry.kind} ${entry.seamName ?? ""} — nothing was written; answer it with ${mockHintOf(entry)}`,
    );
    this.name = "DryRunInterceptedSignal";
  }
}

/** The stores a dry run answers instead of the application's: made when the dry run first asks. */
export interface OverlayHost {
  /** The in-memory store of `contract` for this dry run, over `production` when it reads through; `undefined` = the live one. */
  readonly overlayOf: (contract: Class, production: object, run: DryRunScope) => object | undefined;
}

/** The boundary a kept call left the process at, as a replay looks it up. */
export type ReplayBoundary = "tool" | "action" | "rag" | "mcp" | "a2a";

/** One call a dry run could answer from a kept execution (#1621). */
export interface ReplayedCall {
  readonly boundary: ReplayBoundary;
  readonly name: string;
  readonly input: unknown;
  /** What else decides its answer: a search's `topK`, scope and filter, the conversation of an A2A call. */
  readonly options?: unknown;
}

/**
 * The answers of a kept execution a fork's dry run is given (#1621): asked after the caller's mocks and before anything
 * runs or is simulated. `undefined` — no kept answer, the run goes on as it would; a frozen one throws instead.
 */
export interface DryRunReplay {
  readonly answerTo: (call: ReplayedCall) => Promise<{ readonly value: unknown } | undefined>;
}

/** What a dry run's kept answers give `call`; `undefined` outside a dry run and in one without them. */
export async function replayedAnswer(
  call: ReplayedCall,
): Promise<{ readonly value: unknown } | undefined> {
  return currentDryRunScope()?.replay?.answerTo(call);
}

/** One dry run. */
export class DryRunScope {
  readonly #effects: PendingEffect[] = [];
  readonly #pauses: SimulatedPauseEntry[] = [];
  readonly #warnings = new Set<string>();
  readonly #overlays = new Map<Class, object | undefined>();
  /** The answers of the `Idempotency` calls of this run, by call: a second call of one is a replay. */
  readonly replays = new Map<string, unknown>();

  constructor(
    /** The application instance's store bounds: a dry run of one instance never routes another's stores. */
    readonly owner: object,
    readonly options: ResolvedDryRun,
    private readonly host: OverlayHost | undefined,
    private readonly now: () => Date,
    readonly replay?: DryRunReplay,
  ) {}

  /** The application's clock, as the run reads it: the dates of a synthesized answer come from it. */
  clockNow(): Date {
    return this.now();
  }

  /** The overlay store of `contract` (created once), or `undefined` where the live store serves. */
  overlay(contract: Class, production: object): object | undefined {
    if (this.#overlays.has(contract)) return this.#overlays.get(contract);
    const made = this.host?.overlayOf(contract, production, this);
    this.#overlays.set(contract, made);
    return made;
  }

  /** Records an intercepted write; its payloads are masked when the report is made. */
  record(facts: EffectFacts): PendingEffect {
    const frame = currentFrame();
    if (frame === undefined) throw new TypeError(NOT_IN_A_STEP);
    const { declaredEffect, seamName, target, operation, businessKey, effect } = facts;
    const entry: PendingEffect = {
      kind: facts.kind,
      step: frame.step,
      component: facts.component,
      resolution: facts.resolution,
      ...definedOf({ declaredEffect, seamName, target, operation, businessKey, effect }),
      input: facts.input,
      hasOutput: facts.hasOutput ?? facts.output !== undefined,
      simulatedOutput: facts.output,
      recordedAt: this.now().toISOString(),
      mask: frame.execution.observability,
      tenantId: frame.execution.tenant.tenantId,
    };
    this.#effects.push(entry);
    return entry;
  }

  recordPause(entry: SimulatedPauseEntry): void {
    this.#pauses.push(entry);
  }

  warn(text: string): void {
    this.#warnings.add(text);
  }

  /** The report: every payload through the execution's observability mask first. */
  async report(): Promise<SimulationReport> {
    const effects = await Promise.all(this.#effects.map(maskedEntry));
    const synthesized = effects.filter((one) => one.resolution === "schema-synthesized").length;
    return {
      dryRun: true,
      effects,
      wouldPause: [...this.#pauses],
      warnings: [...this.#warnings],
      summary: {
        interceptedWrites: effects.length,
        synthesizedOutputs: synthesized,
        wouldPauseCount: this.#pauses.length,
      },
    };
  }
}

async function maskedEntry(entry: PendingEffect): Promise<SimulatedEffectEntry> {
  const { mask, tenantId, hasOutput, simulatedOutput, input, partialStep, businessKey, ...rest } =
    entry;
  const show = async (value: unknown): Promise<unknown> =>
    mask === undefined ? value : await inTenant(tenantId, () => mask.value(value));
  return {
    ...rest,
    ...(businessKey === undefined ? {} : { businessKey: (await show(businessKey)) as string }),
    input: await show(input),
    ...(hasOutput ? { simulatedOutput: await show(simulatedOutput) } : {}),
    ...(partialStep === true ? { partialStep: true as const } : {}),
  };
}

/** The dry run the code is in, if any. */
export const currentDryRunScope = (): DryRunScope | undefined => dryRuns.getStore();

/** `work` inside `scope`. */
export const inDryRun = <T>(scope: DryRunScope, work: () => T): T => dryRuns.run(scope, work);

/** `work` outside the dry run it is called in: for the one row that says who asked for it. */
export const outsideDryRun = <T>(work: () => T): T => dryRuns.run(undefined, work);

const MOCK_TABLES: Readonly<Partial<Record<SimulatedEffectKind, string>>> = {
  tool: "tools",
  action: "actions",
  "run-once": "idempotency",
  "send-once": "idempotency",
  fenced: "idempotency",
  mcp: "mcp",
  a2a: "a2a",
};

/**
 * The mock a caller adds to answer a write: `mocks.idempotency["book"]`, `mocks.mcp["notes__put"]`, …; a write of a
 * service no mock names (it is the step's) is answered by the step's own mock.
 */
export function mockHintOf(facts: Pick<EffectFacts, "kind" | "component" | "seamName">): string {
  const isOfStep =
    (facts.kind === "tool" || facts.kind === "action") &&
    facts.seamName !== undefined &&
    facts.seamName !== facts.component;
  if (isOfStep)
    return `mocks.tools["${facts.component}"] / mocks.actions["${facts.component}"] (the step's), or a simulate() of the step`;
  return `mocks.${MOCK_TABLES[facts.kind] ?? facts.kind}["${facts.seamName ?? facts.component}"]`;
}

/** The error of a write nothing answered, under `onUnstubbedWrite: "fail"`. */
export const unstubbedWrite = (facts: EffectFacts): SimulationError.UnstubbedWrite =>
  new SimulationError.UnstubbedWrite({
    message: `dry run: ${facts.component} reached a write (${facts.kind}${facts.seamName === undefined ? "" : ` "${facts.seamName}"`}, ${facts.declaredEffect ?? "undeclared effect"}) with no mock and no simulate() — nothing was written; add ${mockHintOf(facts)} to the dry run, or run with onUnstubbedWrite: "synthesize"`,
    component: facts.component,
    seamKind: facts.kind,
    seamName: facts.seamName,
    declaredEffect: facts.declaredEffect,
  });

/** The value of a mock for `input`: the value itself, or what the function answers. */
export async function mockedValue(mock: DryRunMockValue, input: unknown): Promise<unknown> {
  return typeof mock === "function" ? await (mock as (input: unknown) => unknown)(input) : mock;
}

/** The mock of `table[key]`, if the caller gave one. */
export function mockOf(
  table: Readonly<Record<string, DryRunMockValue>> | undefined,
  key: string,
): { readonly mock: DryRunMockValue } | undefined {
  return table !== undefined && Object.hasOwn(table, key) ? { mock: table[key] } : undefined;
}

export type { DryRunResolution };
