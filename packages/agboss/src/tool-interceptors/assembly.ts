import type { Class } from "../components/injection.js";
import type { AgentMeta } from "../components/meta-types.js";
import { kebabNameProblem } from "../flow/names.js";
import { throwIfViolated, violation, type RuleViolation } from "../graph/rule-error.js";
import { toolInterceptorMetaOf, type ToolInterceptorMeta } from "./decorator.js";
import { droppedTargetsOf, toolHooksOf, ToolHookPhase } from "./hooks.js";
import { effectiveToolInterceptors } from "./levels.js";
import { toolNameOf, toolTypesOf } from "./tool-types.js";

/**
 * A workflow's tool interceptors as assembled (#384): each listed class checked — its name is
 * kebab-case, its class has a `@BeforeTool` / `@AfterTool` method, `beforeAnyTool` or
 * `afterAnyTool` (`[tool-interceptor.missing-handler]`), every target is a tool, no tool has two
 * methods in one phase, no method is a misspelt hook — and each agent's chain per tool, outer
 * first. Any rule broken fails the assembly, all at once.
 */

/** What an interceptor's class hooks: the names of the tools of its target methods, the catch-alls. */
export interface ToolInterceptorHooks {
  readonly before: readonly string[];
  readonly after: readonly string[];
  readonly beforeAny: boolean;
  readonly afterAny: boolean;
  /** The tools of its `@AfterToolError` methods (#1527); absent when it has none, so its hash stays. */
  readonly afterError?: readonly string[];
  /** Whether it has `afterAnyToolError` (#1527); absent when not. */
  readonly afterAnyError?: true;
}

/** The method each target tool's calls go to, by phase. */
export interface ToolInterceptorMethods {
  readonly before: ReadonlyMap<Class, string>;
  readonly after: ReadonlyMap<Class, string>;
  readonly afterError: ReadonlyMap<Class, string>;
}

/** One tool interceptor as assembled: its class, its record, its methods. */
export interface LoadedToolInterceptor {
  readonly type: Class;
  readonly name: string;
  readonly description?: string;
  readonly hooks: ToolInterceptorHooks;
  readonly methods: ToolInterceptorMethods;
}

/** A workflow's tool interceptors: each agent's chain by tool name, and every one listed. */
export interface AssembledToolInterceptors {
  readonly byAgent: ReadonlyMap<string, ReadonlyMap<string, readonly LoadedToolInterceptor[]>>;
  readonly interceptors: readonly LoadedToolInterceptor[];
  /** Per agent: the `@Tool` class of each tool name it calls (names may repeat across agents). */
  readonly toolTypes: ReadonlyMap<string, ReadonlyMap<string, Class>>;
  /** Per agent: the interceptors of its upper levels and its own, which meet every call, even of a tool nobody resolved. */
  readonly agentLevel: ReadonlyMap<string, readonly LoadedToolInterceptor[]>;
}

/** What the levels above the agents are: the application's list, the workflow's and its name. */
export interface ToolInterceptorOwners {
  readonly application: readonly Class[];
  readonly workflow: readonly Class[];
  readonly workflowExcludes?: readonly Class[];
  readonly workflowName: string;
}

const hasMethod = (cls: Class, method: string): boolean =>
  typeof Reflect.get(cls.prototype as object, method) === "function";

/** The target-bound methods of a class by phase and tool class; the first of a tool's wins. */
export const methodsOf = (cls: Class): ToolInterceptorMethods => {
  const by = (phase: ToolHookPhase): Map<Class, string> => {
    const map = new Map<Class, string>();
    for (const hook of toolHooksOf(cls))
      if (hook.phase === phase)
        for (const tool of hook.tools) if (!map.has(tool)) map.set(tool, hook.method);
    return map;
  };
  return {
    before: by(ToolHookPhase.Before),
    after: by(ToolHookPhase.After),
    afterError: by(ToolHookPhase.AfterError),
  };
};

/** The hooks of an interceptor's class. */
export const hooksOf = (cls: Class): ToolInterceptorHooks => {
  const methods = methodsOf(cls);
  const names = (map: ReadonlyMap<Class, string>): string[] =>
    [...map.keys()].flatMap((tool) => toolNameOf(tool) ?? []);
  const afterError = names(methods.afterError);
  return {
    before: names(methods.before),
    after: names(methods.after),
    beforeAny: hasMethod(cls, "beforeAnyTool"),
    afterAny: hasMethod(cls, "afterAnyTool"),
    ...(afterError.length === 0 ? {} : { afterError }),
    ...(hasMethod(cls, "afterAnyToolError") ? { afterAnyError: true as const } : {}),
  };
};

const ANY_HOOKS = new Set(["beforeAnyTool", "afterAnyTool", "afterAnyToolError"]);

/** The decorator of a phase, as a message names it. */
const DECORATOR_OF: Readonly<Record<ToolHookPhase, string>> = {
  [ToolHookPhase.Before]: "BeforeTool",
  [ToolHookPhase.After]: "AfterTool",
  [ToolHookPhase.AfterError]: "AfterToolError",
};
const HOOK_LIKE = /^(before|after)\w*Tool\w*$/u;

/** The rules of the target-bound methods: tools only, one method per tool and phase. */
function targetViolations(cls: Class, meta: ToolInterceptorMeta): RuleViolation[] {
  const found: RuleViolation[] = [];
  const seen = new Set<string>();
  for (const hook of toolHooksOf(cls))
    for (const tool of hook.tools) {
      const name = toolNameOf(tool);
      const key = `${hook.phase}:${name ?? ""}`;
      const decorator = DECORATOR_OF[hook.phase];
      if (name === undefined)
        found.push(
          violation(
            "tool-interceptor.target-not-a-tool",
            `${meta.name}: ${cls.name}.${hook.method} names ${tool.name || "(anonymous class)"}, which is not a @Tool class`,
            [cls.name],
          ),
        );
      else if (seen.has(key))
        found.push(
          violation(
            "tool-interceptor.duplicate-hook",
            `${meta.name}: ${cls.name} has two @${decorator} methods for ${name} — one method per tool; share a rule through a private method`,
            [cls.name],
          ),
        );
      seen.add(key);
    }
  for (const dropped of droppedTargetsOf(cls))
    found.push(
      violation(
        "tool-interceptor.override-drops-target",
        `${meta.name}: ${cls.name}.${dropped.method} overrides a parent's @${DECORATOR_OF[dropped.phase]} method and leaves out ${dropped.tools.map((tool) => tool.name || "(anonymous class)").join(", ")} — list every target of the parent's method, or give the new hook another method name`,
        [cls.name],
      ),
    );
  return found;
}

/** A method named like a hook that is none: a typo, or the 0.1.0 `beforeToolCall`. */
function unknownHookViolations(cls: Class, meta: ToolInterceptorMeta): RuleViolation[] {
  const decorated = new Set(toolHooksOf(cls).map((hook) => hook.method));
  const names = new Set<string>();
  for (
    let proto: object | null = cls.prototype as object;
    proto !== null && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  )
    for (const name of Object.getOwnPropertyNames(proto)) names.add(name);
  return [...names]
    .filter((method) => HOOK_LIKE.test(method) && !ANY_HOOKS.has(method) && !decorated.has(method))
    .map((method) =>
      violation(
        "tool-interceptor.unknown-hook",
        `${meta.name}: ${cls.name}.${method} is no hook of a tool interceptor — decorate it with @BeforeTool(Tool) / @AfterTool(Tool) / @AfterToolError(Tool), or name it beforeAnyTool / afterAnyTool / afterAnyToolError`,
        [cls.name],
      ),
    );
}

/** Every rule one interceptor class breaks: its name, its methods. */
export function toolInterceptorViolations(cls: Class, meta: ToolInterceptorMeta): RuleViolation[] {
  const found: RuleViolation[] = [];
  const problem = kebabNameProblem(meta.name, "a tool interceptor");
  if (problem !== undefined) found.push(violation(problem.code, problem.message, [cls.name]));
  const hooks = toolHooksOf(cls);
  if (hooks.length === 0 && ![...ANY_HOOKS].some((name) => hasMethod(cls, name)))
    found.push(
      violation(
        "tool-interceptor.missing-handler",
        `${meta.name}: ${cls.name} has no @BeforeTool(Tool), @AfterTool(Tool), @AfterToolError(Tool), beforeAnyTool(call), afterAnyTool(call) or afterAnyToolError(error) method`,
        [cls.name],
      ),
    );
  return [...found, ...targetViolations(cls, meta), ...unknownHookViolations(cls, meta)];
}

/** An interceptor class as assembled; none for a class that is not one. */
export function loadedToolInterceptorOf(cls: Class): LoadedToolInterceptor | undefined {
  const meta = toolInterceptorMetaOf(cls);
  if (meta === undefined) return undefined;
  return {
    type: cls,
    name: meta.name,
    ...(meta.description === undefined ? {} : { description: meta.description }),
    hooks: hooksOf(cls),
    methods: methodsOf(cls),
  };
}

/** The workflow's tool interceptors over its application's; a broken rule fails the assembly. */
export function toolInterceptorPartsOf(
  owners: ToolInterceptorOwners,
  agents: readonly AgentMeta[],
): AssembledToolInterceptors {
  const effective = effectiveToolInterceptors({ ...owners, agents });
  const interceptors = effective.classes.flatMap((cls) => loadedToolInterceptorOf(cls) ?? []);
  throwIfViolated([
    ...effective.violations,
    ...interceptors.flatMap((loaded) => {
      const meta = toolInterceptorMetaOf(loaded.type);
      return meta === undefined ? [] : toolInterceptorViolations(loaded.type, meta);
    }),
  ]);
  const of = (classes: readonly Class[]): LoadedToolInterceptor[] =>
    classes.flatMap((cls) => interceptors.find((loaded) => loaded.type === cls) ?? []);
  const byAgent = new Map(
    [...effective.byAgent].map(([agent, tools]) => [
      agent,
      new Map([...tools].map(([tool, classes]) => [tool, of(classes)] as const)),
    ]),
  );
  const toolTypes = toolTypesOf(agents, byAgent, effective.ofAgent);
  const agentLevel = new Map(
    [...effective.ofAgent].map(([agent, classes]) => [agent, of(classes)] as const),
  );
  return { byAgent, interceptors, toolTypes, agentLevel };
}
