import { caseFieldViolations } from "./case-field-rules.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { isCodeJudge } from "../../components/judge-decorators.js";
import { checkedJudgeOf } from "../../components/judge-parts.js";
import type { Class } from "../../components/injection.js";
import type { DtoClass } from "../../dto/types.js";
import { requireApplication } from "../../application/application.js";
import { startsOfApplication } from "../../application/application-starts.js";
import { outputClassesOf } from "../../flow/finish-output.js";
import { checkWorkflow } from "../../flow/analyse/analyse.js";
import { childWorkflowOf, withChildWorkflows } from "../../flow/analyse/child-workflow.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { reachableFrom } from "../../flow/analyse/flow-graph.js";
import { dtoLabel, shapeLabel } from "../../flow/analyse/labels.js";
import { isJudgedBy, judgedShapeOf } from "../../flow/analyse/rules/text-agents.js";
import {
  agentsOf,
  sameFamilyWarnings,
  type JudgedAgent,
} from "../../flow/analyse/rules/judge-family.js";
import { kindSuffixProblem } from "../../flow/names.js";
import { violation, type RuleViolation } from "../../graph/rule-error.js";
import type { JudgeEvalCheck } from "./checks.js";
import type { EvalSuiteMeta } from "./eval-suite.decorator.js";
import { boundClassesOf } from "../../a2a/a2a-effect-reach.js";
import { nodeLiveRepeatViolations, nodeSuiteViolations } from "./node-suite-rules.js";
import { workflowLiveViolations, workflowModeViolations } from "./workflow-suite-rules.js";
import type { OpenedStart, Repeats } from "./live-effects.js";
import { policyViolations } from "./policy-rules.js";

/**
 * The assembly rules of an `@EvalSuite` (#396), against the application it runs on: its `name`
 * ends with `-eval-suite` and its class with `EvalSuite` (`[name.kind-suffix]`), its start is a
 * start of the application (`[eval.unknown-start]`), every case name is unique
 * (`[eval.duplicate-case]`), `runs` is a whole number from 1 (`[eval.runs-invalid]`), every judge is a `@Judge` (`[judge.not-a-judge]`, its model rules) and
 * judges the output of a finish the start reaches (`[eval.judge-wrong-output]`) — one value, never a
 * list; a run that ends at a finish its judge does not judge fails that check. A model judge has a
 * provider pinned for it (`[eval.judge-missing-provider]`).
 */

const CLASS_SUFFIX = "EvalSuite";

/** A start's `name` (`refund-workflow-start`), its class name when it is not a start. */
function startNameOf(start: Class): string {
  const declaration = declarationOf(start);
  return declaration?.kind === ComponentKind.WorkflowStart ? declaration.options.name : start.name;
}

function nameViolations(suite: Class, meta: EvalSuiteMeta): RuleViolation[] {
  const found: RuleViolation[] = [];
  const problem = kindSuffixProblem(meta.name, ComponentKind.EvalSuite);
  if (problem !== undefined) found.push(violation(problem.code, problem.message, [meta.name]));
  const className = suite.name;
  if (className.length <= CLASS_SUFFIX.length || !className.endsWith(CLASS_SUFFIX))
    found.push(
      violation("name.kind-suffix", `class ${className} — name it ${className}${CLASS_SUFFIX}`, [
        meta.name,
      ]),
    );
  return found;
}

function duplicateCases(meta: EvalSuiteMeta): RuleViolation[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const { name } of meta.cases) (seen.has(name) ? twice : seen).add(name);
  return [...twice].map((name) =>
    violation(
      "eval.duplicate-case",
      `${meta.name}: two cases are named "${name}" — a case name is unique in its suite (it keys reports and baselines)`,
      [meta.name],
    ),
  );
}

/** `runs` is a whole number from 1 (#864): a suite with another one never runs (the CLI's `--runs` and `runEvalSuite` check theirs at run time). */
function runsViolations(meta: EvalSuiteMeta): RuleViolation[] {
  const { runs } = meta;
  if (runs === undefined || (Number.isInteger(runs) && runs >= 1)) return [];
  return [
    violation(
      "eval.runs-invalid",
      `${meta.name}: runs is a whole number from 1, got ${String(runs)}`,
      [meta.name],
    ),
  ];
}

/** The workflow the start opens, walked: its graph and the start's node; undefined for none. */
function openedBy(workflows: readonly Class[], start: Class): OpenedStart | undefined {
  for (const workflow of withChildWorkflows(workflows)) {
    const child = childWorkflowOf(workflow);
    const entry = child?.starts.find((found) => found.component === start);
    if (entry === undefined) continue;
    return { entry: entry.name, graph: checkWorkflow(workflow).analysis?.graph, workflow };
  }
  return undefined;
}

/** The output classes of the finishes the start reaches, in the workflow it opens. */
function reachedOutputs(opened: OpenedStart): readonly DtoClass[] {
  const { graph } = opened;
  if (graph === undefined) return [];
  return [...reachableFrom([opened.entry], graph.edges)].flatMap((name) => {
    const declaration = graph.nodes.get(name)?.declaration;
    return declaration?.kind === ComponentKind.WorkflowFinish
      ? outputClassesOf(declaration.options.output)
      : [];
  });
}

/**
 * The suite's warnings (#396 PR 5, S2 Q9): each model judge of the suite against every agent of the
 * workflow its start opens — `[judge.same-model-family]`, an error under `language: { warnings: error }`.
 */
export function evalSuiteWarnings(application: Class, meta: EvalSuiteMeta): RuleViolation[] {
  const { options } = requireApplication(application, "checkEvalSuite");
  if (meta.start === undefined) return [];
  const graph = openedBy(options.workflows, meta.start)?.graph;
  const agents: readonly JudgedAgent[] = graph === undefined ? [] : agentsOf(graph);
  return judgesOf(meta).flatMap((check) =>
    sameFamilyWarnings(check.judge, agents, `${meta.name}: `),
  );
}

function wrongOutput(
  meta: EvalSuiteMeta,
  start: Class,
  check: JudgeEvalCheck,
  outputs: readonly DtoClass[],
): RuleViolation[] {
  const judge = checkedJudgeOf(`@EvalSuite "${meta.name}"`, check.judge).meta;
  const outputsJudged = judgedShapeOf(judge.output);
  const what = `${meta.name}: ${judge.name} judges ${shapeLabel(judge.output)}, but the runs of ${startNameOf(start)} end at finishes with ${outputs.map(dtoLabel).join(", ") || "no output"}`;
  if (outputsJudged.isList)
    return [
      violation(
        "eval.judge-wrong-output",
        `${what} — an eval judge judges the finish's output, one value: set @Judge({ output }) to it`,
        [judge.name],
      ),
    ];
  const judged = outputs.some((output) =>
    outputsJudged.classes.some((judged) => isJudgedBy(output, judged)),
  );
  if (judged) return [];
  const message = `${what} — it judges none of them: set @Judge({ output }) to a finish's output (oneOf(…) for several)`;
  return [violation("eval.judge-wrong-output", message, [judge.name])];
}

/** Every judge of the suite: its checks', then each case's, each class once. */
function judgesOf(meta: EvalSuiteMeta): readonly JudgeEvalCheck[] {
  const all = [...meta.judges, ...meta.cases.flatMap((c) => c.judges ?? [])];
  return [...new Set(all)].map((judge) => ({ judge }));
}

/**
 * A model judge runs on a provider pinned apart from the candidate's (#1328): its own
 * `@Judge({ modelProvider })`, else the suite's, else the application's — none of the three is
 * `[eval.judge-missing-provider]`. A code judge calls no model.
 */
function missingProviders(application: Class, meta: EvalSuiteMeta): RuleViolation[] {
  const { options } = requireApplication(application, "checkEvalSuite");
  if (meta.modelProvider !== undefined || options.modelProvider !== undefined) return [];
  return judgesOf(meta).flatMap((check) => {
    const judge = checkedJudgeOf(`@EvalSuite "${meta.name}"`, check.judge).meta;
    if (isCodeJudge(judge) || judge.modelProvider !== undefined) return [];
    const message = `${meta.name}: ${judge.name} calls a model, and no model provider is pinned for it — set @Judge({ modelProvider }), @EvalSuite({ modelProvider }) or @Application({ modelProvider })`;
    return [violation("eval.judge-missing-provider", message, [judge.name])];
  });
}

/** What only a node suite has, on a suite of a workflow's start (fail closed: it would be ignored). */
function startSuiteViolations(meta: EvalSuiteMeta): RuleViolation[] {
  const only = (field: string): RuleViolation =>
    violation(
      "eval.node-only-field",
      `${meta.name}: ${field} belongs to a suite of one node (@EvalSuite({ target })), and this suite runs a workflow's start`,
      [meta.name],
    );
  return [
    ...(meta.modelCassette === undefined ? [] : [only("modelCassette")]),
    ...meta.cases.flatMap((c) =>
      c.expected === undefined ? [] : [only(`case "${c.name}": expected`)],
    ),
  ];
}

/** Every rule violation of a suite on its application. */
export function evalSuiteViolations(
  application: Class,
  suite: Class,
  meta: EvalSuiteMeta,
): RuleViolation[] {
  const found = [
    ...nameViolations(suite, meta),
    ...duplicateCases(meta),
    ...caseFieldViolations(meta),
    ...runsViolations(meta),
    ...policyViolations(meta),
  ];
  const { options } = requireApplication(application, "checkEvalSuite");
  const { start } = meta;
  if (start === undefined) return [...found, ...nodeSuiteViolations(meta, boundClassesOf(options))];
  const opened = openedBy(options.workflows, start);
  if (opened === undefined) {
    const starts = startsOfApplication(application).map((start) => start.name);
    const message = `${meta.name}: ${startNameOf(start)} is not a start of ${application.name} — its starts: ${starts.join(", ")}`;
    return [...found, violation("eval.unknown-start", message, [meta.name])];
  }
  const outputs = reachedOutputs(opened);
  return [
    ...found,
    ...startSuiteViolations(meta),
    ...workflowModeViolations(meta),
    ...workflowLiveViolations(options, meta, opened),
    ...judgesOf(meta).flatMap((check) => wrongOutput(meta, start, check, outputs)),
    ...missingProviders(application, meta),
  ];
}

/**
 * `[eval.live-repeats-effect]` of one run (#884): what the run was asked for — `--runs`, the variants it runs too,
 * `--concurrency` — read as the suite's own `runs` and variants are.
 */
export function liveRunViolations(
  application: Class,
  meta: EvalSuiteMeta,
  repeats: Repeats,
): RuleViolation[] {
  const { options } = requireApplication(application, "checkEvalSuite");
  if (meta.start === undefined)
    return nodeLiveRepeatViolations(meta, boundClassesOf(options), repeats);
  const opened = openedBy(options.workflows, meta.start);
  return opened === undefined ? [] : workflowLiveViolations(options, meta, opened, repeats);
}
