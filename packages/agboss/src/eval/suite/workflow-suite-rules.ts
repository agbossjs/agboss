import type { ApplicationOptions } from "../../application/application.js";
import { boundClassesOf } from "../../a2a/a2a-effect-reach.js";
import { violation, type RuleViolation } from "../../graph/rule-error.js";
import type { EvalSuiteMeta } from "./eval-suite.decorator.js";
import {
  isRepeated,
  liveEffectsOf,
  writtenRepeatsOf,
  type OpenedStart,
  type Repeats,
} from "./live-effects.js";
import { ToolEvalMode, type EvalGiven } from "./node-case.js";
import { workflowModeOf } from "./suite-mode.js";

/**
 * The rules of how a suite of a workflow meets what lies outside the process (#884, decisions 101.6 and 109.2):
 * the mode and the options it needs agree (`[eval.tool-eval-mode-options]`), and a `ToolEvalMode.Live` suite
 * never repeats a component that changes something outside (`[eval.live-repeats-effect]`).
 */

/** What `given` answers a boundary with: only `ToolEvalMode.Mock` reads it. */
const ANSWERS = ["tools", "mcp", "rag", "a2a"] as const satisfies readonly (keyof EvalGiven)[];

/** What each case's `given` says that the suite's mode does not read (fail closed: it would be ignored). */
function givenProblems(meta: EvalSuiteMeta, mode: ToolEvalMode): readonly string[] {
  return meta.cases.flatMap(({ name, given }) => [
    ...(mode === ToolEvalMode.Mock
      ? []
      : ANSWERS.filter((key) => given?.[key] !== undefined).map(
          (key) =>
            `case "${name}": given.${key} is read only in ToolEvalMode.Mock, this suite runs ${mode}`,
        )),
    ...(mode !== ToolEvalMode.Sandbox && given?.seed !== undefined
      ? [
          `case "${name}": given.seed is the initial world of ToolEvalMode.Sandbox, this suite runs ${mode}`,
        ]
      : []),
  ]);
}

/** `[eval.tool-eval-mode-options]` of a suite of a workflow: what its mode needs, and what it does not read. */
export function workflowModeViolations(meta: EvalSuiteMeta): RuleViolation[] {
  const mode = workflowModeOf(meta);
  const problems = [
    ...(mode === ToolEvalMode.Cassette && meta.toolCassette === undefined
      ? ["toolEvalMode Cassette needs toolCassette (the *.tool-cassette.json file)"]
      : []),
    ...(mode !== ToolEvalMode.Cassette && meta.toolCassette !== undefined
      ? [`toolCassette is read only in ToolEvalMode.Cassette, this suite runs ${mode}`]
      : []),
    ...(mode !== ToolEvalMode.Sandbox && meta.sandbox !== undefined
      ? [`sandbox is read only in ToolEvalMode.Sandbox, this suite runs ${mode}`]
      : []),
    ...givenProblems(meta, mode),
  ];
  return problems.map((text) =>
    violation("eval.tool-eval-mode-options", `${meta.name}: ${text}`, [meta.name]),
  );
}

/**
 * `[eval.live-repeats-effect]` of a suite of a workflow: a live run that repeats — the suite's own `runs` and
 * variants, or what the run was asked for (`--runs`, `--concurrency`) — would repeat each effect for real.
 */
export function workflowLiveViolations(
  options: ApplicationOptions,
  meta: EvalSuiteMeta,
  opened: OpenedStart,
  repeats: Repeats = writtenRepeatsOf(meta),
): RuleViolation[] {
  if (workflowModeOf(meta) !== ToolEvalMode.Live || !isRepeated(repeats)) return [];
  const effects = liveEffectsOf(options, opened, boundClassesOf(options));
  if (effects.length === 0) return [];
  const what = `ToolEvalMode.Live with repeated runs, variants, profiles or cases at once would repeat ${effects.join(", ")} for real — run it once (runs: 1, no variants, one profile, --concurrency 1), or answer its boundaries from a toolCassette, a given or a sandbox`;
  return [violation("eval.live-repeats-effect", `${meta.name}: ${what}`, [meta.name])];
}
