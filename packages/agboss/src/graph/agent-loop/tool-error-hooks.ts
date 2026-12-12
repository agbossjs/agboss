import { A2AError, McpError } from "../../core/error-families/remote-errors.js";
import {
  decisionTextOf,
  isToolCallDecision,
  outcomeOf,
  ToolCallOutcome,
  ToolFailureKind,
  withToolType,
  type ToolErrorContext,
  type ToolErrorResult,
} from "../../tool-interceptors/decision.js";
import type { RuntimeToolInterceptor } from "../../tool-interceptors/runtime.js";
import type { ToolOutput } from "../../tools/index.js";
import {
  called,
  contextOf,
  InterceptorFailure,
  methodOf,
  type CallSite,
} from "./tool-hook-parts.js";
import { ToolCallStopKind, type ToolCallStop } from "./tool-stops.js";

/**
 * The error hooks of one call's chain (#1527): on a call its tool refused or that failed, inner
 * interceptor first, its `@AfterToolError` method for the tool, then its `afterAnyToolError` — each
 * reads the failure as its model would (the message, whether a remote server is behind it) and gives
 * the text its model reads instead, with a trusted guide, or `ToolCallDecision.block(reason)`, which
 * fails the step. A hook that throws or gives anything else stops the call: the step fails. A chain
 * with no error hook leaves the failure as it is.
 */

/** A failed or refused call's outcome. */
export type FailedOutput = Exclude<ToolOutput<unknown>, { readonly kind: "ok" }>;

/** What the error hooks made of a failure: the text and guides its model reads, or the step's stop. */
export type ErrorHookEnd =
  | { readonly kind: "read"; readonly output: FailedOutput; readonly guides: readonly string[] }
  | { readonly kind: "stopped"; readonly stop: ToolCallStop };

/** How deep a cause chain is read for a remote failure. */
const MAX_CAUSES = 8;

/** The remote side behind a failure: an `McpError` (`mcp`) or an `A2AError` (`a2a`) in its cause chain. */
export function remoteKindOf(cause: unknown): "mcp" | "a2a" | undefined {
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSES && current instanceof Error; depth += 1) {
    if (current instanceof McpError) return "mcp";
    if (current instanceof A2AError) return "a2a";
    current = current.cause;
  }
  return undefined;
}

/** Whether a remote server or agent is behind a failure. */
export const isRemoteFailure = (cause: unknown): boolean => remoteKindOf(cause) !== undefined;

/** The context an error hook reads of a failure. */
const errorContextOf = (site: CallSite, input: unknown, output: FailedOutput): ToolErrorContext => {
  const kind = output.kind === "refused" ? ToolFailureKind.Refused : ToolFailureKind.Error;
  const message = output.kind === "refused" ? output.reason : output.message;
  const isRemote = output.kind === "error" && isRemoteFailure(output.cause);
  return withToolType({ ...contextOf(site, input), kind, message, isRemote }, site.type);
};

const HOOK_RESULT =
  "return { message, guide? } — the text the model reads and a trusted guide — or ToolCallDecision.block(reason)";

/** A plain `{ message, guide? }` with text in both, or none. */
function errorResultOf(produced: unknown): ToolErrorResult | undefined {
  if (typeof produced !== "object" || produced === null || isToolCallDecision(produced))
    return undefined;
  const message: unknown = Reflect.get(produced, "message");
  const guide: unknown = Reflect.get(produced, "guide");
  if (typeof message !== "string") return undefined;
  if (guide === undefined) return { message };
  return typeof guide === "string" && guide !== "" ? { message, guide } : undefined;
}

/** A hook's result read: a new message and guide, the step's stop, or the hook's failure. */
function readResult(
  interceptor: RuntimeToolInterceptor,
  hook: string,
  produced: unknown,
): ToolErrorResult | ToolCallStop {
  if (isToolCallDecision(produced) && outcomeOf(produced) === ToolCallOutcome.Block)
    return {
      kind: ToolCallStopKind.Blocked,
      interceptor: interceptor.name,
      reason: decisionTextOf(produced),
    };
  const result = errorResultOf(produced);
  if (result === undefined)
    throw new InterceptorFailure(interceptor.name, new TypeError(`${hook}: ${HOOK_RESULT}`));
  return result;
}

/** The failure with another message: a refusal's reason, an error's message (its cause kept). */
const withMessage = (output: FailedOutput, message: string): FailedOutput =>
  output.kind === "refused" ? { ...output, reason: message } : { ...output, message };

/** The hooks of one interceptor that read failures of the chain's tool. */
function errorHooksOf(
  interceptor: RuntimeToolInterceptor,
): { name: string; run: (error: ToolErrorContext) => unknown }[] {
  const hooks: { name: string; run: (error: ToolErrorContext) => unknown }[] = [];
  if (interceptor.afterErrorMethod !== undefined) {
    const own = methodOf(interceptor.instance, interceptor.afterErrorMethod);
    hooks.push({ name: interceptor.afterErrorMethod, run: (error) => own(error) });
  }
  if (interceptor.instance.afterAnyToolError !== undefined) {
    const any = methodOf(interceptor.instance, "afterAnyToolError");
    hooks.push({ name: "afterAnyToolError", run: (error) => any(error) });
  }
  return hooks;
}

/** The error hooks, inner first, on a failed or refused call. */
export async function afterError(
  chain: readonly RuntimeToolInterceptor[],
  site: CallSite,
  input: unknown,
  failed: FailedOutput,
): Promise<ErrorHookEnd> {
  let output = failed;
  const guides: string[] = [];
  for (const interceptor of [...chain].reverse())
    for (const hook of errorHooksOf(interceptor)) {
      const error = errorContextOf(site, input, output);
      const produced = await called(interceptor, () => hook.run(error));
      const read = readResult(interceptor, hook.name, produced);
      if ("kind" in read) return { kind: "stopped", stop: read };
      output = withMessage(output, read.message);
      if (read.guide !== undefined) guides.push(read.guide);
    }
  return { kind: "read", output, guides };
}
