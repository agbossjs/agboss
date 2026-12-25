import { StepLocal } from "../core/step-local.js";
import { currentFrame } from "../flow/context/frame.js";
import { usd } from "../units/index.js";
import { CostSource } from "./cost-source.js";
import { NO_PROVIDER } from "./no-provider.js";
import { reportToFrame } from "./report-to-frame.js";
import { ZERO_USAGE, type UsageRecord } from "./usage.js";

/**
 * The model calls a component's code left under way when its run ended (#1872): a judge or an arbiter past its
 * timeout is no longer waited for, but its provider may still answer and bill the call. Each such call is in the
 * step's spend at once as one of unknown cost, no amount; when it answers after all, what it was billed goes to the
 * budgets' ledger alone: the step's record is closed by then, and holds the call already.
 */

/** Who asks which model, on which provider. */
export interface OpenCall {
  readonly caller: string;
  readonly model: string;
  readonly provider?: string | undefined;
}

/** The calls of one run of a component's code that have not answered yet. */
class OpenCalls {
  readonly #open = new Set<OpenCall>();
  #hasEnded = false;

  /** Whether the run is over: nobody records what its calls answer from now on. */
  get hasEnded(): boolean {
    return this.#hasEnded;
  }

  /** `work`, a call of the run, under way until it settles. */
  async track<T>(call: OpenCall, work: () => Promise<T>): Promise<T> {
    this.#open.add(call);
    try {
      return await work();
    } finally {
      this.#open.delete(call);
    }
  }

  /** The run is over: the calls it leaves under way. */
  end(): readonly OpenCall[] {
    this.#hasEnded = true;
    return [...this.#open];
  }
}

const running = new StepLocal<OpenCalls>();

const unknownCostOf = ({ caller, model, provider }: OpenCall): UsageRecord => ({
  ...ZERO_USAGE,
  caller,
  model,
  provider: provider ?? NO_PROVIDER,
  costUsd: usd(0),
  costSource: CostSource.Unknown,
});

/** One run of a component's code; however it ends, the calls it leaves under way go to the step as of unknown cost. */
export async function withOpenCalls<T>(run: () => Promise<T>): Promise<T> {
  const calls = new OpenCalls();
  try {
    return await running.run(calls, run);
  } finally {
    const open = calls.end();
    if (open.length > 0) reportToFrame(open.map(unknownCostOf));
  }
}

/** A model call, under way for the run that makes it; outside such a run, the call alone. */
export const trackedCall = <T>(call: OpenCall, work: () => Promise<T>): Promise<T> =>
  running.getStore()?.track({ ...call }, work) ?? work();

/**
 * What a call was billed, counted in the budgets and their ledger at once: the run may be stopped, by a cancel too, before
 * it hands its spend to anyone. Then to `keep`, or, when the run is over, to nobody else.
 */
export function billed(
  records: readonly UsageRecord[],
  keep: (records: readonly UsageRecord[]) => void,
): void {
  const services = currentFrame()?.services;
  const tally = services?.tally;
  if (running.getStore()?.hasEnded === true) {
    if (tally === undefined) records.forEach((record) => services?.reportUsage?.(record));
    else records.forEach((record) => tally(record, true));
    return;
  }
  keep(tally === undefined ? records : records.map((record) => tally(record)));
}

/** Keeps what a run's calls were billed in `spent`, while the run goes on. */
export const keepingIn =
  (spent: UsageRecord[]) =>
  (records: readonly UsageRecord[]): void => {
    billed(records, (kept) => {
      spent.push(...kept);
    });
  };
