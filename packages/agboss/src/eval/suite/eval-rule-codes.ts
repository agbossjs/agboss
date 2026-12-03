/** Codes of the eval suite rules that live beside the suite (#1328d, #862); the older ones are in `RuleCode`. */
export type EvalRuleCode =
  | "eval.judge-missing-provider"
  | "eval.runs-invalid"
  | "eval.start-or-target"
  | "eval.unknown-target"
  | "eval.target-judges-unsupported"
  | "eval.node-only-field"
  | "eval.tool-eval-mode-options"
  | "eval.live-repeats-effect"
  | "eval.relation-not-applicable"
  | "eval.expected-not-applicable"
  | "eval.bad-retrieval";
