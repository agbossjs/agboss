import { ComponentKind } from "../flow/runtime/records.js";
import type { ApplicationOptions } from "../application/application.js";
import { Idempotency } from "../app/idempotency.js";
import { FencedEffectRepository } from "../infrastructure/fenced-effect.repository.js";
import {
  boundClassesOf,
  declaredEffectOf,
  depsOf,
  effectsOf,
  isMixedMcpServer,
} from "../a2a/a2a-effect-reach.js";
import { A2AMesh } from "../a2a/client/a2a-guard-errors.js";
import { flowClassesOf, withChildWorkflows } from "../flow/analyse/child-workflow.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { tokenName, type Class, type Token } from "./injection.js";
import { serviceViolations } from "./service-rules.js";
import { componentOf } from "./metadata.js";
import type { StepEffectClass } from "./step-effect.js";

/**
 * The effect rules of tools and actions (#1459, decisions 31 & 41 of #1453): every `@Tool` and
 * `@Action` of the application states what a repeat of its step does (`effect`), and what it
 * reaches through `deps` must agree with the statement. Language errors, from the first release:
 *
 * - `[effect.undeclared]` — no `effect` (a JS caller; a TypeScript one does not compile);
 * - `[effect.invalid]` — an unknown class, a `reason` beside a class that takes none;
 * - `[effect.reason-required]` — `"at-least-once"` without a reason (or a blank one);
 * - `[effect.read-only-reaches-write]` — `"read-only"` over a service that changes things outside;
 * - `[effect.idempotent-unprotected]` — `"idempotent"` reaching no `Idempotency` or mesh A2A agent;
 * - `[effect.undo-not-idempotent]` — an undo (`compensateWith`) that is not `"idempotent"`;
 * - `[effect.read-only-with-undo]` — a `"read-only"` action that declares `compensateWith`;
 * - `[effect.simulate-on-read-only]` — a `"read-only"` step that declares `simulate()` (#1620).
 *
 * Messages name classes only, never a value.
 */

const CLASSES: ReadonlySet<string> = new Set<StepEffectClass>([
  "read-only",
  "idempotent",
  "at-least-once",
]);

/** The statement of a tool or an action as recorded; `undefined` for any other class. */
interface Statement {
  readonly effect: unknown;
  readonly reason: unknown;
}

function statementOf(cls: Class): Statement | undefined {
  const tool = componentOf(cls);
  if (tool?.kind === "tool") return { effect: tool.meta.effect, reason: tool.meta.reason };
  const declared = declarationOf(cls);
  if (declared?.kind !== ComponentKind.Action) return undefined;
  return { effect: declared.options.effect, reason: declared.options.reason };
}

/** The steps one flow node is: an action is its own, an agent's tools are its. */
function stepsOfNode(node: Class): readonly Class[] {
  const declared = declarationOf(node);
  if (declared?.kind === ComponentKind.Action) return [node];
  return declared?.kind === ComponentKind.Agent ? (declared.options.tools ?? []) : [];
}

/** The `@Tool`s of the agents and the `@Action`s of every workflow of the application, each once. */
function stepsOf(options: ApplicationOptions): readonly Class[] {
  const steps = new Set<Class>();
  for (const workflow of withChildWorkflows(options.workflows)) {
    const declared = declarationOf(workflow);
    if (declared?.kind !== ComponentKind.Workflow) continue;
    for (const node of flowClassesOf(declared.options.flow))
      for (const step of stepsOfNode(node)) steps.add(step);
  }
  return [...steps].filter((cls) => statementOf(cls) !== undefined);
}

/** The name a step is told by: its own `name`, else its class. */
function nameOf(cls: Class): string {
  const tool = componentOf(cls);
  return (tool?.kind === "tool" ? tool.meta.name : declarationOf(cls)?.options.name) ?? cls.name;
}

/** Whether a reached class is `Idempotency` or an AGBoss mesh peer: it makes a repeat of any write safe, an outbound call included. */
function isGuardOfAnyWrite(effect: Token): boolean {
  if (effect === Idempotency) return true;
  if (typeof effect !== "function") return false;
  const meta = componentOf(effect);
  if (meta?.kind !== "a2a-agent") return false;
  const { mesh, target } = meta.meta;
  return mesh === A2AMesh.Required || (mesh === undefined && target?.application !== undefined);
}

/** Whether a reached class says it leaves the application's own database: `writes-external`, an MCP server or an A2A agent that says nothing included. */
const isOutbound = (effect: Token): boolean =>
  !isGuardOfAnyWrite(effect) && declaredEffectOf(effect) === "writes-external";

/**
 * Whether what a step reaches makes a repeat of it safe: `Idempotency` or a mesh peer for any write; the fenced-effect
 * store only for the step's local database writes — it does not protect a call that leaves (`writes-external`, Decision 89).
 */
function isRepeatSafe(reached: readonly Token[]): boolean {
  if (reached.some(isGuardOfAnyWrite)) return true;
  return reached.includes(FencedEffectRepository) && !reached.some(isOutbound);
}

/** The problems of one step's own statement; none when it is whole. */
function statementProblems(cls: Class, { effect, reason }: Statement): RuleViolation[] {
  const name = nameOf(cls);
  if (effect === undefined)
    return [
      violation(
        "effect.undeclared",
        `${name} declares no effect — say what a repeat of its step does: effect: "read-only", "idempotent" or "at-least-once" (with a reason)`,
        [name],
      ),
    ];
  if (typeof effect !== "string" || !CLASSES.has(effect))
    return [
      violation(
        "effect.invalid",
        `${name}'s effect is none of "read-only", "idempotent", "at-least-once"`,
        [name],
      ),
    ];
  if (effect === "at-least-once")
    return typeof reason === "string" && reason.trim() !== ""
      ? []
      : [
          violation(
            "effect.reason-required",
            `${name} is at-least-once and says no reason — a repeat after a takeover or a timeout is accepted only with one`,
            [name],
          ),
        ];
  return reason === undefined
    ? []
    : [
        violation(
          "effect.invalid",
          `${name} is ${effect} and takes no reason — a reason belongs to "at-least-once"`,
          [name],
        ),
      ];
}

/** Whether a mixed `@McpServer` is only injected directly on `cls` (so AST checks every `this.mcp.call`), never hidden behind an undeclared wrapper. */
function isDirectOnlyMixedMcp(cls: Class, bound: readonly Class[], target: Token): boolean {
  if (!isMixedMcpServer(target)) return false;
  const direct = depsOf(cls);
  if (!direct.includes(target)) return false;
  return !direct.some((dep) => dep !== target && effectsOf(dep, bound).includes(target));
}

/** The problems of one step's statement against what it reaches. */
function reachProblems(cls: Class, effect: unknown, bound: readonly Class[]): RuleViolation[] {
  const name = nameOf(cls);
  const allReached = effectsOf(cls, bound);
  const reached =
    effect === "read-only"
      ? allReached.filter((one) => !isDirectOnlyMixedMcp(cls, bound, one))
      : allReached;
  if (effect === "read-only" && reached.length > 0)
    return [
      violation(
        "effect.read-only-reaches-write",
        `${name} is read-only but reaches ${reached.map((one) => tokenName(one)).join(", ")}, which change things outside the run — declare idempotent or at-least-once`,
        [name],
      ),
    ];
  if (effect === "idempotent" && !isRepeatSafe(reached))
    return [
      violation(
        "effect.idempotent-unprotected",
        `${name} is idempotent but reaches no Idempotency and no mesh A2A agent, and a fenced-effect store protects only the local database — nothing makes its repeat safe; declare at-least-once with a reason or use Idempotency`,
        [name],
      ),
    ];
  return [];
}

/** `[effect.simulate-on-read-only]` (#1620): a read-only step runs live in a dry run, so a `simulate()` on it would never be called. */
function simulateProblems(cls: Class, effect: unknown): RuleViolation[] {
  if (
    effect !== "read-only" ||
    typeof Reflect.get(cls.prototype as object, "simulate") !== "function"
  )
    return [];
  const name = nameOf(cls);
  return [
    violation(
      "effect.simulate-on-read-only",
      `${name} is read-only and declares simulate() — read-only steps run live in dryRun; remove simulate() or declare idempotent / at-least-once`,
      [name],
    ),
  ];
}

/** The problems of an action's undo: it is idempotent, and a read-only action has none. */
function undoProblems(cls: Class): RuleViolation[] {
  const declared = declarationOf(cls);
  if (declared?.kind !== ComponentKind.Action) return [];
  const name = nameOf(cls);
  const undo = declared.options.compensateWith;
  if (undo === undefined) return [];
  const found: RuleViolation[] = [];
  if (statementOf(cls)?.effect === "read-only")
    found.push(
      violation(
        "effect.read-only-with-undo",
        `${name} is read-only and declares compensateWith ${nameOf(undo)} — there is nothing to undo`,
        [name],
      ),
    );
  if (statementOf(undo)?.effect !== "idempotent")
    found.push(
      violation(
        "effect.undo-not-idempotent",
        `${nameOf(undo)} undoes ${name} and must be idempotent: a rollback runs again after a takeover`,
        [nameOf(undo)],
      ),
    );
  return found;
}

/** `[effect.*]` of an application: every tool and action against its own statement and what it reaches. */
export function effectViolations(options: ApplicationOptions): RuleViolation[] {
  const bound = boundClassesOf(options);
  const steps = stepsOf(options);
  return [...serviceViolations(bound, steps), ...stepViolations(steps, bound)];
}

/** The problems of every tool and action. */
function stepViolations(steps: readonly Class[], bound: readonly Class[]): RuleViolation[] {
  return steps.flatMap((cls) => {
    const statement = statementOf(cls);
    if (statement === undefined) return [];
    const own = statementProblems(cls, statement);
    return [
      ...own,
      ...(own.length === 0 ? reachProblems(cls, statement.effect, bound) : []),
      ...simulateProblems(cls, statement.effect),
      ...undoProblems(cls),
    ];
  });
}
