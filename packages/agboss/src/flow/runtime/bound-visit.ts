import { lazyLoad } from "../../infrastructure/clock.js";
import { CompensationEntryStatus, type CompensationEntry } from "../compensation.js";
import type { BoundFailure, BoundSite } from "./compensation/bound-failure.js";
import { FailedAt } from "./compensation/failed-at.js";
import type { ExecutionStateType } from "./state.js";

/** The failure an earlier pass of a visit undid for (`bound-failure.ts`), read only where an entry is open. */

type Where = Omit<BoundSite, "entries" | "scope"> & { readonly state: ExecutionStateType };

async function boundFailure(
  { state, ...site }: Where,
  entries: readonly CompensationEntry[],
  at: FailedAt,
): Promise<BoundFailure | undefined> {
  const isOpen = entries.some((entry) => entry.status === CompensationEntryStatus.Open);
  if (!isOpen || site.parts?.trees === undefined) return undefined;
  const { boundFailureOf } = await lazyLoad(import("./compensation/bound-failure.js"));
  return boundFailureOf({ ...site, entries, scope: state.scope }, at);
}

/** Before the step runs: raised again, it does not run. */
export const boundBeforeStep = (where: Where): Promise<BoundFailure | undefined> =>
  boundFailure(where, where.state.compensations, FailedAt.Step);

/** Before its launch is dispatched, the entries the step just `opened` among the others. */
export async function boundAtDispatch(
  where: Where,
  // Stryker disable next-line ArrayDeclaration: iterating a string yields characters whose status is never Open, so isOpen stays false
  opened: readonly CompensationEntry[] = [],
): Promise<Error | undefined> {
  const entries = [...where.state.compensations, ...opened];
  return (await boundFailure(where, entries, FailedAt.Dispatch))?.failure;
}

/** Returns the bound dispatch failure when a launch is about to be dispatched, else `undefined`. */
export const boundForLaunch = (
  hasLaunch: boolean,
  where: Where,
  opened: readonly CompensationEntry[] | undefined,
): Promise<Error | undefined> =>
  hasLaunch ? boundAtDispatch(where, opened) : Promise.resolve(undefined);
