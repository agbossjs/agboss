import { LimitError } from "../../core/error-families/limit-errors.js";
import { isPaidError } from "../../core/error-families/paid.js";
import { joinedSpend, spendNotIn } from "../../finops/pass-spend.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import type { FrameSpec } from "../context/frame.js";
import type { BudgetCheck } from "../../budgets/budget-check.js";
import { takeCarriedRecords } from "./carried-records.js";
import {
  CarriedByScope,
  carrierOf,
  currentScope,
  executionOfScope,
  isObject,
  stepScopeOf,
  type CarryScope,
} from "./carried-scope.js";

export { spendNotIn };

/**
 * What a failure carries of the spend its execution's state does not hold (#899): a step's loop keeps what
 * it spent in a state of its own, which ends with the failure — so whoever records the failure (its step,
 * its child, its root) takes the spend from the error, once.
 *
 * It is kept beside the error, by scope (`carried-scope.ts`), with the error's own `usage` — what it was made
 * with, which is of the first execution that met the error and is counted once. That execution's error shows the
 * whole as its `usage` and `spend`, for whoever reads it; nothing is counted from what it shows. Once a second
 * execution meets the same object, it shows no more than it was made with: neither reads the other's spend.
 */
const beside = new CarriedByScope<readonly UsageRecord[]>();

/** The `usage` an error was made with, once it shows more. */
const made = new WeakMap<object, readonly UsageRecord[]>();

/** The execution an error's own `usage` is of. */
const owners = new WeakMap<object, string>();

/** The errors whose own `usage` a state holds. */
const taken = new WeakSet<object>();

/** Puts `usage` on the error; a frozen one keeps what it has. */
const showOn = (error: object, usage: readonly UsageRecord[]): boolean =>
  Reflect.defineProperty(error, "usage", { value: usage, enumerable: true, configurable: true });

/** Whether the error is the scope's execution's: the first to meet it. For a second one it shows its own `usage` again. */
function isOwn(error: object, scope: CarryScope): boolean {
  const execution = executionOfScope(scope);
  const owner = owners.get(error) ?? execution;
  owners.set(error, owner);
  if (owner === execution) return true;
  const original = made.get(error);
  if (original !== undefined) showOn(error, original);
  return false;
}

/** The error's own `usage`, while no state holds it. */
function ownSpendOf(error: object, scope: CarryScope): readonly UsageRecord[] {
  if (!isPaidError(error) || !isOwn(error, scope) || taken.has(error)) return [];
  return made.get(error) ?? error.usage;
}

/** Spend a failure carries that the scope's state does not hold yet: the running step's, unless told. */
export function unrecordedSpendOf(
  error: unknown,
  scope: CarryScope = currentScope(),
): readonly UsageRecord[] {
  if (!isObject(error)) return [];
  const own = ownSpendOf(error, scope);
  const kept = beside.get(error, scope);
  return kept === undefined ? own : [...kept, ...own];
}

/** Shows `usage` on an error of the scope's execution. */
function show(error: object, usage: readonly UsageRecord[], scope: CarryScope): void {
  if (!isPaidError(error) || !isOwn(error, scope)) return;
  if (!made.has(error)) made.set(error, error.usage);
  showOn(error, usage);
}

/** Adds what was spent before the failure to what it carries, before it; a call it carries already is not added. */
export function carrySpend(
  error: unknown,
  earlier: readonly UsageRecord[],
  scope: CarryScope = currentScope(),
): void {
  if (!isObject(error)) return;
  const added = spendNotIn(joinedSpend([], earlier), unrecordedSpendOf(error, scope));
  if (added.length === 0) return;
  beside.set(error, scope, [...added, ...(beside.get(error, scope) ?? [])]);
  // not on a limit's: one stops every branch of a launch, each with a spend of its own
  if (!(error instanceof LimitError)) show(error, unrecordedSpendOf(error, scope), scope);
}

/** What was thrown, as an error that carries what was spent before it. */
export function withSpend(thrown: unknown, earlier: readonly UsageRecord[]): unknown {
  const error = carrierOf(thrown);
  carrySpend(error, earlier);
  return error;
}

/** Takes the spend off the error: whoever records it next in this execution does not count it a second time. */
export function takeSpend(
  error: unknown,
  scope: CarryScope = currentScope(),
): readonly UsageRecord[] {
  const usage = unrecordedSpendOf(error, scope);
  beside.take(error, scope);
  if (isObject(error) && isPaidError(error) && isOwn(error, scope)) taken.add(error);
  return usage;
}

/**
 * What the failure of a stopped step carries, with what the step had `answered` for, counted at once (#1872): the run
 * ended with its cancel and may never see this error.
 */
export function tallyCarried(
  error: unknown,
  scope: CarryScope,
  budgets: BudgetCheck,
  answered: readonly UsageRecord[] = [],
): void {
  const carried = [...answered, ...unrecordedSpendOf(error, scope)];
  if (carried.length > 0) replaceSpend(error, budgets.tally(carried), scope);
}

/** What a step threw, as an error that carries its spend: counted at once when the run was stopped. */
export function stoppedFailureOf(
  thrown: unknown,
  frame: FrameSpec,
  config: RunnableConfig | undefined,
  budgets: BudgetCheck,
): unknown {
  const error = carrierOf(thrown);
  if (config?.signal?.aborted === true) tallyCarried(error, stepScopeOf(frame), budgets);
  return error;
}

/** Makes `usage` all the error carries in the scope: its own is in it already. */
export function replaceSpend(
  error: unknown,
  usage: readonly UsageRecord[],
  scope: CarryScope = currentScope(),
): void {
  takeSpend(error, scope);
  if (!isObject(error)) return;
  beside.set(error, scope, usage);
  show(error, usage, scope);
}

/**
 * A child's error that its parent's step fails with as it is: the parent's from now on, with the child's whole spend.
 * One error may stop several children of a launch (an exhausted budget's): its `usage` then shows only the child that
 * handed it up last. Each child's spend is kept beside it by scope, and nothing is counted from what it shows.
 */
export function handSpendUp(
  error: object,
  usage: readonly UsageRecord[],
  child: CarryScope,
  parent: CarryScope = currentScope(),
): void {
  if (isOwn(error, child)) owners.set(error, executionOfScope(parent));
  replaceSpend(error, usage, parent);
}

/**
 * Called once a state holds what `error` carried — its spend, its visit's calls and step: the error may go on
 * (a launch fails with its branch's), and whoever records it next must not count them a second time.
 */
export function markCarriedRecorded(error: unknown, scope: CarryScope = currentScope()): void {
  takeCarriedRecords(error, scope);
  takeSpend(error, scope);
}

/**
 * What ended a step was no failure of it (a hand-over, a hold): the step runs again, so no record is made of its visit;
 * what it spent goes up to the ledger, on what is `raised` instead of the error, or on the error itself.
 */
export function onlySpendUp(
  error: unknown,
  from: CarryScope,
  raised: unknown = error,
  to: CarryScope = currentScope(),
): void {
  takeCarriedRecords(error, from);
  carrySpend(raised, takeSpend(error, from), to);
}
