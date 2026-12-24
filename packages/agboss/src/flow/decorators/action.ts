import { ComponentKind } from "../runtime/records.js";
import { recordOptionKeys } from "../../components/option-keys.js";
import { ACTION_KEYS } from "../../components/decorator-options.js";
import { callerFile } from "../../components/call-site.js";
import { captureCallSite } from "../../core/diagnostics/source-span.js";
import type { Class, ResolvedAll, Token } from "../../components/injection.js";
import type { Milliseconds } from "../../units/index.js";
import type { OutputShape } from "../dto-wrappers.js";
import type { StepEffectOptions } from "../../components/step-effect.js";
import { declared, recordDeclaration, type InputFields } from "./declaration.js";

/**
 * `@Action` (was `@WorkflowAction`) — a code node: `execute(input: InputOf<Self>)`, sync or async
 * (a pure data mapping returns its value; no `input` declared: `execute()`). Without `output` it is
 * done for its side effect and the flow goes straight to the next `.to…`. `implements
 * ActionHandler<Self>` is optional: it only checks the signature.
 *
 * Once an erasure (`app.eraseData`) of its tree has completed, the framework refuses every write it guards: a `fenced`,
 * `sendOnce` or `runOnce` that has not begun, a checkpoint, any next step. It cannot stop an `execute` that already runs: one
 * that ignores `executionContext.signal` can still make an effect of its own, and a request already on the wire is not called
 * back. For whatever must not happen after an erasure pass the signal on, and use `fenced`, `sendOnce` or `runOnce`.
 */
export interface ActionBaseOptions<TDeps extends readonly Token[] = readonly Token[]> {
  /** Ends with `-action` (`send-offer-action`). */
  readonly name: string;
  readonly description: string;
  readonly input?: InputFields;
  /** What it returns; what the values are about is said in the flow (#299). */
  readonly output?: OutputShape;
  /**
   * The `@Action` that undoes it (#339): it reads only what the path holds right after this one
   * (`[action.invalid-compensator-input]`), is no model call and undoes nothing itself. A side path
   * after it that ends at a finish runs it, newest first (`[flow.uncompensated-action]`).
   */
  readonly compensateWith?: Class<ExecuteMethod>;
  /**
   * The `@Action` after which nothing undoes it any more (#339); without it, a finish commits it.
   * Every path from it to a finish runs this one or its undo (`[flow.uncommitted-action]`).
   */
  readonly committedBy?: Class<ExecuteMethod>;
  /**
   * How long `execute` may run, with units: `timeout: seconds(30)`, above 0 and at most 24 hours
   * (`[limits.timeout-invalid]`). Left out, the cascade gives it: `@Workflow({ defaults: { actions:
   * { timeout } } })`, else `@Application({ defaults: { actions: { timeout } } })`. There is no built-in
   * value: an action with neither is `[limits.timeout-required]` (#1462).
   *
   * A timed-out action may STILL FINISH: the framework cannot stop your code, only stop waiting for
   * it. So `execute` must honour `executionContext.signal` (inject `ExecutionContext`): it aborts at
   * the timeout, on a cancel and when the lease is lost — pass it to `fetch` and to your client.
   * Past the timeout the outcome is UNKNOWN, not failed:
   * - the step fails with `StepError.ActionOutcomeUnknown`: its effect may have happened, so
   *   nothing retries or undoes it — settle it in the flow's `.onError` or by an operator;
   * - retrying is the flow's explicit choice (`.onError`); only an effect through `Idempotency`
   *   (`runOnce`, `sendOnce`) is safe to repeat, the key recognises it; a raw effect (a direct
   *   HTTP charge) runs again;
   * - a write the orphaned `execute` then attempts through the framework (`Idempotency`, the fence)
   *   is refused; a write to your own store is yours to guard with the signal and a key.
   */
  readonly timeout?: Milliseconds;
  /** Constructor dependencies, in order; checked against the constructor by the compiler. */
  readonly deps?: TDeps;
}

/**
 * The options of `@Action`. `effect` is required (#1459): `"read-only"` (it changes nothing
 * outside), `"idempotent"` (every write goes through `Idempotency`: a takeover that runs the step
 * again repeats nothing) or `"at-least-once"` with a `reason` (a repeat is accepted). `agboss check`
 * verifies it against what the action reaches; an undo (`compensateWith`) is `"idempotent"`, and a
 * `"read-only"` action has none.
 */
export type ActionOptions<TDeps extends readonly Token[] = readonly Token[]> =
  ActionBaseOptions<TDeps> & StepEffectOptions;

/**
 * What an action's class has: `execute(input)` — sync or async, or `execute()` when it takes no input;
 * the execution comes through `deps: [ExecutionContext]` (#280).
 */
export interface ExecuteMethod {
  execute(input: never): unknown;
  /** What a dry run (#1620) answers instead of `execute` for an action that is not read-only: reads only. */
  simulate?(input: never): unknown;
}

export function Action<const TDeps extends readonly Token[] = []>(options: ActionOptions<TDeps>) {
  const source = callerFile();
  const span = captureCallSite();
  return <TClass extends new (...args: ResolvedAll<TDeps>) => ExecuteMethod>(
    value: TClass,
  ): TClass => {
    recordOptionKeys(value, "Action", options, ACTION_KEYS);
    recordDeclaration(value, declared(ComponentKind.Action, options, source, span));
    return value;
  };
}
