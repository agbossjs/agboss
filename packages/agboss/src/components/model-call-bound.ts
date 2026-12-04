import { AsyncLocalStorage } from "node:async_hooks";
import { LimitError } from "../core/error-families/limit-errors.js";
import { usd } from "../units/index.js";

/**
 * How many model calls one run of a component's code may make (#1462): a code `@Judge` or `@Arbiter` that
 * injects its own model, and a `@Tool` that injects `DecisionModel`, declare `maxModelCalls` — a whole
 * number from 1 — so a loop in their code cannot call a model without end. One bound counts one run (one
 * `judge()`, one `@Arbitrate` method, one tool call); the call that would be the next past the limit
 * throws `LimitError.Agent` before any request is made.
 */
export class ModelCallBound {
  #calls = 0;

  constructor(
    private readonly component: string,
    private readonly max: number,
  ) {}

  /** Counts the call about to start; past the limit it is refused. */
  take(): void {
    this.#calls += 1;
    if (this.#calls <= this.max) return;
    throw new LimitError.Agent({
      key: `${this.component}.maxModelCalls`,
      limit: this.max,
      actual: this.#calls,
      path: [],
      spentUsd: usd(0),
      usage: [],
    });
  }
}

const bounds = new AsyncLocalStorage<ModelCallBound>();

/**
 * Runs one run of a component's code (a tool call) with its `maxModelCalls`, which the injected
 * `DecisionModel` counts against — one bound per async context; none declared: no bound.
 */
export const withModelCalls = <TResult>(
  component: string,
  max: number | undefined,
  work: () => TResult,
): TResult => (max === undefined ? work() : bounds.run(new ModelCallBound(component, max), work));

/** Counts a decision about to be asked against the bound of the tool call running now; none: unbounded. */
export const takeModelCall = (): void => {
  bounds.getStore()?.take();
};
