import { ComponentKind } from "../../flow/runtime/records.js";
import { componentOf } from "../../components/metadata.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { effectsOf } from "../../a2a/a2a-effect-reach.js";
import type { Class } from "../../components/injection.js";
import { violation, type RuleViolation } from "../../graph/rule-error.js";
import type { EvalRuleCode } from "./eval-rule-codes.js";
import type { EvalCase } from "./cases.js";
import type { EvalSuiteMeta } from "./eval-suite.decorator.js";
import { ToolEvalMode } from "./node-case.js";
import { VariantRelationKind } from "./variant-relation.js";

/**
 * The assembly rules of a suite of one node (#862), on top of the ones every suite has: its `target`
 * is an `@Agent` or a `@Router` (`[eval.unknown-target]`); exactly one of `start` / `target`
 * (`[eval.start-or-target]`); a node suite has no `judges` yet (`[eval.target-judges-unsupported]`);
 * its tool-eval mode and the options it needs agree (`[eval.tool-eval-mode-options]`); a live node
 * run never repeats a tool that is not read-only (`[eval.live-repeats-effect]`); a relation or an
 * `expected` that the node cannot show is refused (`[eval.relation-not-applicable]`,
 * `[eval.expected-not-applicable]`).
 */

/** The target of a suite and what kind of node it is; none when there is no target or it is neither an agent nor a router. */
export function nodeOf(
  meta: EvalSuiteMeta,
):
  | { readonly target: Class; readonly kind: ComponentKind.Agent | ComponentKind.Router }
  | undefined {
  const { target } = meta;
  if (target === undefined) return undefined;
  const kind = declarationOf(target)?.kind;
  return kind === ComponentKind.Agent || kind === ComponentKind.Router
    ? { target, kind }
    : undefined;
}

/** What kind of node the suite's target is; none when it is neither an agent nor a router. */
export const nodeKindOf = (
  meta: EvalSuiteMeta,
): ComponentKind.Agent | ComponentKind.Router | undefined => nodeOf(meta)?.kind;

/**
 * The tools of an agent target a repeat would repeat for real, by name (#884, #1459): one that is not
 * `read-only`, and one that says it is and reaches — through its `deps` — a service, an MCP server or an
 * A2A agent that writes or says nothing of what it does (an unstated one counts as `writes-external`).
 */
function effectfulToolsOf(meta: EvalSuiteMeta, bound: readonly Class[]): readonly string[] {
  const declaration = meta.target === undefined ? undefined : declarationOf(meta.target);
  if (declaration?.kind !== ComponentKind.Agent) return [];
  return (declaration.options.tools ?? []).flatMap((tool) => {
    const component = componentOf(tool);
    if (component?.kind !== "tool") return [];
    const { effect, name } = component.meta as { effect?: string; name: string };
    return effect === "read-only" && effectsOf(tool, bound).length === 0 ? [] : [name];
  });
}

const bad = (meta: EvalSuiteMeta, code: EvalRuleCode, what: string): RuleViolation =>
  violation(code, `${meta.name}: ${what}`, [meta.name]);

/** Pairs of (the option is wrong for the mode, why), for the violations of `tool-eval-mode-options`. */
function modeOptionProblems(meta: EvalSuiteMeta, mode: ToolEvalMode): readonly string[] {
  const needs = (is: boolean, text: string): readonly string[] => (is ? [text] : []);
  const isCassette = mode === ToolEvalMode.Cassette;
  const isSandbox = mode === ToolEvalMode.Sandbox;
  return [
    ...needs(
      isCassette && meta.toolCassette === undefined,
      "toolEvalMode Cassette needs toolCassette (the *.tool-cassette.json file)",
    ),
    ...needs(
      !isCassette && meta.toolCassette !== undefined,
      `toolCassette is read only in ToolEvalMode.Cassette, this suite runs ${mode}`,
    ),
    ...needs(
      isSandbox && (meta.sandbox ?? []).length === 0,
      "toolEvalMode Sandbox needs sandbox: the services the tools run over",
    ),
    ...needs(
      !isSandbox && meta.sandbox !== undefined,
      `sandbox is read only in ToolEvalMode.Sandbox, this suite runs ${mode}`,
    ),
    ...needs(
      !isSandbox && meta.cases.some((c) => c.given?.seed !== undefined),
      `a case's given.seed is the initial world of ToolEvalMode.Sandbox, this suite runs ${mode}`,
    ),
    ...needs(
      mode === ToolEvalMode.Live && meta.cases.some((c) => c.given !== undefined),
      "a case's given has nothing to answer in ToolEvalMode.Live: the real tools run",
    ),
  ];
}

/** A live run that repeats (runs, variants) would repeat its effectful tools for real. */
function liveRepeatViolations(meta: EvalSuiteMeta, bound: readonly Class[]): RuleViolation[] {
  const isRepeated = (meta.runs ?? 1) > 1 || meta.cases.some((c) => (c.variants?.length ?? 0) > 0);
  const effectful = effectfulToolsOf(meta, bound);
  if (!isRepeated || effectful.length === 0) return [];
  const what = `ToolEvalMode.Live with repeated runs or variants would repeat ${effectful.join(", ")} for real — only read-only tools that reach no write (a service, an MCP server or an A2A agent that writes or says nothing of itself) may be repeated live`;
  return [bad(meta, "eval.live-repeats-effect", what)];
}

function modeViolations(meta: EvalSuiteMeta, bound: readonly Class[]): RuleViolation[] {
  const mode = meta.toolEvalMode ?? ToolEvalMode.Mock;
  const options = modeOptionProblems(meta, mode).map((text) =>
    bad(meta, "eval.tool-eval-mode-options", text),
  );
  return [...options, ...(mode === ToolEvalMode.Live ? liveRepeatViolations(meta, bound) : [])];
}

/** What a variant's relation cannot show on this kind of node. */
function isRelationInapplicable(relation: VariantRelationKind, isRouter: boolean): boolean {
  const isRouting =
    relation === VariantRelationKind.SameRoute || relation === VariantRelationKind.ExpectedRoute;
  return (isRouting && !isRouter) || relation === VariantRelationKind.MustClarify;
}

function expectedViolations(meta: EvalSuiteMeta, written: EvalCase, isRouter: boolean) {
  const { expected } = written;
  const name = `case "${written.name}"`;
  const route = expected?.route !== undefined && !isRouter;
  const output = expected?.output !== undefined && isRouter;
  return [
    ...(route
      ? [
          bad(
            meta,
            "eval.expected-not-applicable",
            `${name}: expected.route is a router's, the target is an agent`,
          ),
        ]
      : []),
    ...(output
      ? [
          bad(
            meta,
            "eval.expected-not-applicable",
            `${name}: expected.output is an agent's, the target is a router`,
          ),
        ]
      : []),
  ];
}

function variantViolations(meta: EvalSuiteMeta, written: EvalCase, isRouter: boolean) {
  return (written.variants ?? []).flatMap((variant, index) =>
    isRelationInapplicable(variant.relation.kind, isRouter)
      ? [
          bad(
            meta,
            "eval.relation-not-applicable",
            `case "${written.name}": variant ${String(index + 1)} has relation ${variant.relation.kind}, which ${isRouter ? "a router" : "an agent"} run cannot show`,
          ),
        ]
      : [],
  );
}

function caseViolations(meta: EvalSuiteMeta, kind: ComponentKind): RuleViolation[] {
  const isRouter = kind === ComponentKind.Router;
  return meta.cases.flatMap((written) => [
    ...expectedViolations(meta, written, isRouter),
    ...variantViolations(meta, written, isRouter),
  ]);
}

/** Every rule violation of a node suite beyond the name and duplicate-case rules. */
export function nodeSuiteViolations(
  meta: EvalSuiteMeta,
  bound: readonly Class[] = [],
): RuleViolation[] {
  if (meta.target === undefined)
    return [
      bad(
        meta,
        "eval.start-or-target",
        "name the start of a workflow (start) or the node to run (target)",
      ),
    ];
  const kind = nodeKindOf(meta);
  if (kind === undefined)
    return [
      bad(
        meta,
        "eval.unknown-target",
        `${meta.target.name} is not an @Agent or a @Router — a suite runs one of them on its own`,
      ),
    ];
  const judges = [...meta.judges, ...meta.cases.flatMap((c) => c.judges ?? [])];
  const refused =
    judges.length === 0
      ? []
      : [
          bad(
            meta,
            "eval.target-judges-unsupported",
            "a suite of one node takes no judges yet: judge its output in a suite of the workflow",
          ),
        ];
  return [...modeViolations(meta, bound), ...caseViolations(meta, kind), ...refused];
}
