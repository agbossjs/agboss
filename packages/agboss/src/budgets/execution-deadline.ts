import { LimitError } from "../core/error-families/limit-errors.js";
import type { UsageRecord } from "../finops/usage.js";
import { type Milliseconds, type Usd } from "../units/index.js";

/**
 * An execution's deadline (#398 PR 2): `app.execute(…, { deadline: seconds(30) })`, or the time a
 * trusted mesh caller still waits (its envelope's `deadline.remaining`), the smaller of the two —
 * fixed on the application's `Clock` at the execution's start and kept in its state, so a pause
 * counts as time and a resume after the deadline fails. Checked where the budgets are: before every
 * step that can spend (#634) and before every model call.
 */
export interface ExecutionDeadline {
  /** When it passes (ISO 8601, the `Clock`). */
  readonly at: string;
  /** The duration it was set to. */
  readonly deadline: Milliseconds;
}

/** Whether `delay` is a delay: a finite number — none, `NaN` and `Infinity` are not. */
const isDelay = (delay: number | undefined): delay is number => Number.isFinite(delay);

/** The deadline of a new execution started now, of `delay`; `undefined` without one. */
export function deadlineFrom(now: Date, delay: number | undefined): ExecutionDeadline | undefined {
  if (!isDelay(delay)) return undefined;
  const deadline = Math.max(0, Math.round(delay)) as Milliseconds;
  return { at: new Date(now.getTime() + deadline).toISOString(), deadline };
}

/** Where an execution was when its deadline passed, and what it had spent. */
interface DeadlinePlace {
  readonly path: readonly string[];
  readonly spentUsd: Usd;
  readonly usage: readonly UsageRecord[];
}

/** The error of an execution whose deadline passed. */
export const deadlineErrorOf = (
  { deadline, at }: ExecutionDeadline,
  { path, spentUsd, usage }: DeadlinePlace,
): LimitError.Deadline =>
  new LimitError.Deadline({ deadline, deadlineAt: new Date(at), path, spentUsd, usage });

/** Throws `LimitError.Deadline` once `now` reached the deadline. */
export function checkDeadline(
  deadline: ExecutionDeadline | undefined,
  now: Date,
  place: DeadlinePlace,
): void {
  if (deadline === undefined || now.getTime() < Date.parse(deadline.at)) return;
  throw deadlineErrorOf(deadline, place);
}

/** The smaller of two optional delays. */
export const earliestOf = (
  first: number | undefined,
  second: number | undefined,
): number | undefined =>
  first === undefined ? second : second === undefined ? first : Math.min(first, second);

/** An execution's context values with its deadline (none → as they are). */
export const withExecutionDeadline = <TValues extends object>(
  values: TValues,
  deadline: ExecutionDeadline | undefined,
): TValues => (deadline === undefined ? values : { ...values, deadline });
