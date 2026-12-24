import "../polyfills/symbol-metadata.js";
import type { Class } from "../components/injection.js";
import { METADATA_KEY } from "../polyfills/symbol-metadata.js";
import type { ToolHandlerClass } from "../components/decorators.js";
import type { ToolInputOf, ToolOutputOf, UnionToIntersection } from "../tools/index.js";
import type { ToolCallDecision, ToolErrorContext, ToolErrorResult } from "./decision.js";

/**
 * The target-bound hooks of a `@ToolInterceptor` (#1295): `@BeforeTool(OrderStatusTool)` decides on
 * one tool's call with its input DTO, `@AfterTool(OrderStatusTool)` reads or replaces its output.
 * Several tools in one decorator (`@BeforeTool(A, B)`) share one method: it takes the union of
 * their inputs and may rewrite the input only to what every one of them accepts. Which method
 * serves which tool is recorded in the class's decorator metadata, never read from a name or an
 * arity.
 */

/** Which phase a hook is of. */
export enum ToolHookPhase {
  Before = "before",
  After = "after",
  /** On a call that failed or that its tool refused (#1527): `@AfterToolError`. */
  AfterError = "after-error",
}

/** One decorated method as recorded: its name, its phase and the tools it serves. */
export interface ToolHook {
  readonly phase: ToolHookPhase;
  readonly method: string;
  readonly tools: readonly Class[];
}

const hooks = new WeakMap<object, ToolHook[]>();

/** The tool classes a hook decorator takes: at least one `@Tool` class. */
export type ToolTargets = readonly [ToolHandlerClass, ...ToolHandlerClass[]];

/** What a `@BeforeTool` method is: the call's input in, the decision out. */
export type BeforeToolMethod<This, TTools extends ToolTargets> = (
  this: This,
  input: ToolInputOf<InstanceType<TTools[number]>>,
) =>
  | ToolCallDecision<UnionToIntersection<ToolInputOf<InstanceType<TTools[number]>>>>
  | Promise<ToolCallDecision<UnionToIntersection<ToolInputOf<InstanceType<TTools[number]>>>>>;

/** What an `@AfterTool` method is: the output (and the input of the call) in, the output out — never a decision (`AfterTool`). */
export type AfterToolMethod<This, TTools extends ToolTargets> = (
  this: This,
  output: ToolOutputOf<InstanceType<TTools[number]>>,
  input: ToolInputOf<InstanceType<TTools[number]>>,
) =>
  | UnionToIntersection<ToolOutputOf<InstanceType<TTools[number]>>>
  | Promise<UnionToIntersection<ToolOutputOf<InstanceType<TTools[number]>>>>;

/**
 * What an `@AfterToolError` method is (#1527): the failure in, the text its model reads (with a guide)
 * out — or `ToolCallDecision.block(reason)`, which fails the step.
 */
export type AfterToolErrorMethod<This> = (
  this: This,
  error: ToolErrorContext,
) => ToolErrorResult | ToolCallDecision | Promise<ToolErrorResult | ToolCallDecision>;

/** What a method decorator's context gives the recorder. */
interface HookContext {
  readonly name: string | symbol;
  readonly metadata: DecoratorMetadataObject | undefined;
}

function recorder(
  phase: ToolHookPhase,
  name: string,
  tools: readonly Class[],
): (value: unknown, context: HookContext) => void {
  return (_value, context) => {
    const { metadata } = context;
    if (metadata === undefined)
      throw new TypeError(
        `@${name} on ${String(context.name)}: decorator metadata is missing — import "@agboss/core" first`,
      );
    const recorded = hooks.get(metadata) ?? [];
    hooks.set(metadata, [...recorded, { phase, method: String(context.name), tools }]);
  };
}

/**
 * `@BeforeTool(OrderStatusTool) skip({ orderId }: OrderLookupDto): ToolCallDecision` — the method
 * deciding on the calls of those tools: `allow()`, `allow({ input })`, `reply(message)` or
 * `block(reason)`. A method taking the input gets the validated DTO (a call with invalid arguments
 * goes the tool's own way, to the model as an invalid-arguments error); a method taking none runs
 * before the validation.
 */
export function BeforeTool<const TTools extends ToolTargets>(
  ...tools: TTools
): <This>(
  value: BeforeToolMethod<This, TTools>,
  context: ClassMethodDecoratorContext<This, BeforeToolMethod<This, TTools>> & {
    readonly static: false;
  },
) => void {
  return recorder(ToolHookPhase.Before, "BeforeTool", tools);
}

/**
 * `@AfterTool(OrderStatusTool) strip({ status }: OrderStatusDto): OrderStatusDto` — the method
 * giving the output the model reads in place of the tool's, validated against the tool's output DTO.
 * The tool has run, so the method changes the answer and cannot refuse the call: one that throws, or gives anything but the tool's output
 * (a `ToolCallDecision` too), has the answer withheld from the model; the step goes on and an error is logged (#1763). Refuse with
 * `block(reason)` in a `@BeforeTool` method.
 */
export function AfterTool<const TTools extends ToolTargets>(
  ...tools: TTools
): <This>(
  value: AfterToolMethod<This, TTools>,
  context: ClassMethodDecoratorContext<This, AfterToolMethod<This, TTools>> & {
    readonly static: false;
  },
) => void {
  return recorder(ToolHookPhase.After, "AfterTool", tools);
}

/**
 * `@AfterToolError(OrderStatusTool) explain(error: ToolErrorContext): ToolErrorResult` (#1527) — the
 * method that reads a failed or refused call of those tools before its model does: it may mask or
 * reword the message, add a trusted `guide`, or `block(reason)` the step. Inner interceptor first.
 */
export function AfterToolError(...tools: ToolTargets): <This>(
  value: AfterToolErrorMethod<This>,
  context: ClassMethodDecoratorContext<This, AfterToolErrorMethod<This>> & {
    readonly static: false;
  },
) => void {
  return recorder(ToolHookPhase.AfterError, "AfterToolError", tools);
}

/** A subclass's hook that replaced a parent's one of the same phase and method, and its parent's targets it dropped. */
export interface DroppedTargets {
  readonly phase: ToolHookPhase;
  readonly method: string;
  readonly tools: readonly Class[];
}

function mergedHooksOf(cls: Class): { hooks: ToolHook[]; dropped: DroppedTargets[] } {
  const chain: ToolHook[][] = [];
  for (
    let metadata: unknown = Reflect.get(cls, METADATA_KEY);
    typeof metadata === "object" && metadata !== null;
    metadata = Object.getPrototypeOf(metadata)
  ) {
    const own = hooks.get(metadata);
    if (own !== undefined) chain.unshift(own);
  }
  const merged = new Map<string, ToolHook>();
  const dropped: DroppedTargets[] = [];
  for (const hook of chain.flat()) {
    const key = `${hook.phase}:${hook.method}`;
    const parent = merged.get(key);
    if (parent === undefined) {
      merged.set(key, hook);
      continue;
    }
    const lost = parent.tools.filter((tool) => !hook.tools.includes(tool));
    if (lost.length > 0) dropped.push({ phase: hook.phase, method: hook.method, tools: lost });
    // the parent's targets are never lost: the union stays, the assembly refuses the override
    merged.set(key, { ...hook, tools: [...new Set([...parent.tools, ...hook.tools])] });
  }
  return { hooks: [...merged.values()], dropped };
}

/**
 * The `@BeforeTool` / `@AfterTool` methods of an interceptor class, its parents' included (a
 * subclass keeps every hook its parent declares — a parent's blocking hook never stops running
 * silently). A subclass's hook on the same method name and phase replaces the parent's method but
 * keeps the union of both target lists, so no parent target is lost; one that drops a parent's
 * target is `[tool-interceptor.override-drops-target]` at the assembly. Parents first, in
 * declaration order.
 */
export function toolHooksOf(cls: Class): readonly ToolHook[] {
  return mergedHooksOf(cls).hooks;
}

/** The parent targets a subclass's same-named hooks leave out (each is a rule violation). */
export function droppedTargetsOf(cls: Class): readonly DroppedTargets[] {
  return mergedHooksOf(cls).dropped;
}
