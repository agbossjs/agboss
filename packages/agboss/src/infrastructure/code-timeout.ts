import { StepError } from "../core/error-families/step-errors.js";
import type { CodeKind } from "../core/error-families/step-error-specs.js";
import { stepCoordinatesOf } from "../graph/step-coordinates.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { Milliseconds } from "../units/index.js";
import { withOpenCalls } from "../finops/open-calls.js";
import { timeoutOn, type Clock } from "./clock.js";

/**
 * The wall-clock bound of the code of a read-only component (#1462, decision 102): a code router, arbiter,
 * judge, guardrail, `@ChannelSelector` or pause hook runs against `defaults.actions.timeout` (or its own).
 * Past it the step fails with `StepError.CodeTimeout` — not `ActionOutcomeUnknown`: this code changes
 * nothing, so nothing is unknown and a retry is safe. The framework cannot stop the code, only stop waiting: a model
 * call it leaves under way is counted once (`open-calls.ts`, #1872).
 */

/** What is bounded: the component, its kind, and the bound — none declared, none run. */
export interface CodeSite {
  readonly name: string;
  readonly kind: CodeKind;
  readonly timeout?: Milliseconds | undefined;
  readonly clock?: Clock | undefined;
}

/** The bound of the code a component runs: the cascade's timeout and the clock that counts it; none of either, none applied. */
export type CodeBound = Pick<CodeSite, "timeout" | "clock">;

/** `work` against the site's timeout: its result, or a rejection with `StepError.CodeTimeout` the moment it fires. */
export const boundedCode = <T>(
  site: CodeSite,
  nodeKind: ComponentKind,
  work: () => T | Promise<T>,
): Promise<T> => withOpenCalls(() => raced(site, nodeKind, work));

async function raced<T>(
  site: CodeSite,
  nodeKind: ComponentKind,
  work: () => T | Promise<T>,
): Promise<T> {
  const { name, kind, timeout, clock } = site;
  const result = Promise.resolve().then(work);
  if (timeout === undefined || clock === undefined) return result;
  const expired = timeoutOn(
    clock,
    timeout,
    () =>
      new StepError.CodeTimeout({
        ...stepCoordinatesOf(name, nodeKind),
        codeName: name,
        codeKind: kind,
        timeout,
        message: `The ${kind} "${name}" ran past its timeout of ${String(timeout)} ms`,
      }),
  );
  const late = new Promise<never>((_resolve, reject) => {
    expired.signal.addEventListener("abort", () => {
      reject(expired.signal.reason as Error);
    });
  });
  try {
    return await Promise.race([result, late]);
  } finally {
    expired.release();
  }
}

/** The site of a component's code: the cascade's `bound`, its own `timeout` over it when it declares one. */
export const codeSite = (
  name: string,
  kind: CodeKind,
  bound: CodeBound,
  own?: Milliseconds,
): CodeSite => ({ name, kind, ...bound, ...(own === undefined ? {} : { timeout: own }) });
