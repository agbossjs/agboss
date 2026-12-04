/**
 * What a sourced item (a case, a suite's policy, a judge) may take from the framework (#1467, Decision 125): the builders of the
 * public eval API, the decorators of a suite, a stub and a judge, the enumerations they take, and the verdict of a code judge. Each is
 * a pure value: it reads no file, no network, runs nothing of its own. The DTO classes of `@agboss/core/dto` may be named (an `output`),
 * never called. Every other name of the framework — the runners, the fixtures readers — is outside the subset.
 */
export const FRAMEWORK_NAMES: ReadonlySet<string> = new Set([
  "EvalSuite",
  "Injectable",
  "Judge",
  "JudgeVerdict",
  "EvalBudgetLimit",
  "EvalCascade",
  "EvalCheckKind",
  "EvalParetoMetric",
  "EvalTier",
  "CheckStatus",
  "ToolEvalMode",
  "VariantRelationKind",
  "answerPause",
  "customRelation",
  "evalCase",
  "expectedFinish",
  "expectedRoute",
  "mustClarify",
  "passTime",
  "pastTurn",
  "reassignPause",
  "replyToPause",
  "sameDecision",
  "sameRoute",
  "toolCall",
  "toolInvariant",
  "turn",
  "variant",
]);

/** The public entry points a sourced item may import from: never `@agboss/core/internal`, never another path of the package. */
const FRAMEWORK_MODULES: ReadonlySet<string> = new Set([
  "@agboss/core",
  "@agboss/core/eval",
  "@agboss/core/dto",
]);

/** Whether an external line `module#name` of a closure is the framework's and in the subset. */
export function isFrameworkLine(line: string): boolean {
  const at = line.lastIndexOf("#");
  const module = line.slice(0, at);
  const name = line.slice(at + 1);
  if (!FRAMEWORK_MODULES.has(module)) return false;
  // a named import of the allowlist, a DTO class by its name, a bare import of an entry point (it loads nothing of its own); never a namespace
  return module === "@agboss/core/dto"
    ? name !== "*"
    : name.startsWith("(") || FRAMEWORK_NAMES.has(name);
}
