import { SimulationError } from "../core/error-families/simulation-errors.js";
import type { StepEffectClass } from "../components/step-effect.js";
import type { Class } from "../components/injection.js";
import { isToolRefusal } from "../tools/index.js";
import { refuseUndeclaredServices } from "./dry-run-service.js";
import { inComponent } from "./effect-guard.js";
import {
  currentDryRunScope,
  DryRunInterceptedSignal,
  mockedValue,
  mockOf,
  replayedAnswer,
  unstubbedWrite,
  type DryRunScope,
} from "./dry-run-scope.js";

/**
 * A `@Tool` or `@Action` under a dry run (#1620, ADR-0046): the four tiers in their order. A step
 * that is `read-only` runs live. Any other is answered by, in order, the caller's mock, its own
 * `simulate(input)` (run read-only), nothing at all for a class that allows ambient effects (its
 * `execute` is never entered), and otherwise its `execute` runs and every write inside it is answered at its seam —
 * the one a seam could not answer unwinds the step, which answers with a value of its output DTO.
 */

/** One step as a dry run sees it. */
export interface DryStep {
  readonly kind: "tool" | "action";
  /** The step's name: its mock's key and what the report calls it. */
  readonly name: string;
  readonly effect: StepEffectClass | undefined;
  /** The step's class: what it reaches through `deps` is checked before it runs. */
  readonly component: Class;
  /** `@AllowAmbientEffects` on its class: its `execute` may write where nothing sees it. */
  readonly ambient: boolean;
  readonly input: unknown;
  /** The step's own `simulate`, when it has one. */
  readonly simulate: ((input: never) => unknown) | undefined;
  readonly execute: () => unknown;
  /** Checks an answer against the step's output; throws what the output rejects. */
  readonly check: (value: unknown) => void;
  /** A value of the step's output DTO, made from its shape. */
  readonly synthesize: () => unknown;
}

function checked(step: DryStep, value: unknown, target: string): void {
  try {
    step.check(value);
  } catch (error) {
    throw new SimulationError.InvalidMock({
      message: `dry run: the answer for ${target} is not a valid output of ${step.name}: ${error instanceof Error ? error.message : "invalid"}`,
      target,
      issue: error instanceof Error ? error.message : "invalid",
    });
  }
}

function recorded(
  run: DryRunScope,
  step: DryStep,
  resolution: "mock" | "replayed-call" | "component-simulate" | "schema-synthesized",
  value: unknown,
): void {
  run.record({
    kind: step.kind,
    component: step.name,
    seamName: step.name,
    declaredEffect: step.effect,
    input: step.input,
    output: value,
    hasOutput: value !== undefined,
    resolution,
  });
}

async function synthesized(run: DryRunScope, step: DryStep): Promise<unknown> {
  const facts = {
    kind: step.kind,
    component: step.name,
    seamName: step.name,
    declaredEffect: step.effect,
    input: step.input,
    resolution: "schema-synthesized" as const,
  };
  if (run.options.onUnstubbedWrite === "fail") throw unstubbedWrite(facts);
  const value = step.synthesize();
  checked(step, value, `${step.kind}s.${step.name}`);
  recorded(run, step, "schema-synthesized", value);
  return value;
}

/** The result of `step` under the dry run in progress; `run` is it, `step.execute` the live way. */
export async function dryRunStep(step: DryStep): Promise<unknown> {
  const run = currentDryRunScope();
  if (run === undefined) return step.execute();
  const mock = mockOf(
    step.kind === "tool" ? run.options.mocks.tools : run.options.mocks.actions,
    step.name,
  );
  if (mock !== undefined) {
    const value = await mockedValue(mock.mock, step.input);
    checked(step, value, `${step.kind}s.${step.name}`);
    recorded(run, step, "mock", value);
    return value;
  }
  const kept = await keptAnswer(run, step);
  return kept === undefined ? unansweredStep(run, step) : kept.value;
}

/** The answer the source of a fork kept for the very same call (#1621), checked as a live one is. */
async function keptAnswer(
  run: DryRunScope,
  step: DryStep,
): Promise<{ readonly value: unknown } | undefined> {
  const { name, input } = step;
  const kept = await replayedAnswer({ boundary: step.kind, name, input });
  if (kept === undefined || isToolRefusal(kept.value)) return kept;
  checked(step, kept.value, `${step.kind}s.${name}`);
  if (step.effect !== "read-only") recorded(run, step, "replayed-call", kept.value);
  return kept;
}

/** The result of a step nothing answers: a read runs, a write is simulated. */
async function unansweredStep(run: DryRunScope, step: DryStep): Promise<unknown> {
  refuseUndeclaredServices(step.component);
  if (step.effect === "read-only") {
    if (step.ambient)
      run.warn(
        `${step.name} is read-only and allows ambient effects: nothing checks what it reaches`,
      );
    return step.execute();
  }
  if (step.simulate !== undefined) {
    const simulate = step.simulate;
    const value = await inComponent(step.name, "read-only", () => simulate(step.input as never));
    checked(step, value, `${step.kind}s.${step.name}`);
    recorded(run, step, "component-simulate", value);
    return value;
  }
  if (step.ambient) return synthesized(run, step);
  try {
    return await step.execute();
  } catch (error) {
    if (!(error instanceof DryRunInterceptedSignal)) throw error;
    const value = step.synthesize();
    checked(step, value, `${step.kind}s.${step.name}`);
    error.entry.partialStep = true;
    error.entry.simulatedOutput = value;
    error.entry.hasOutput = value !== undefined;
    return value;
  }
}
