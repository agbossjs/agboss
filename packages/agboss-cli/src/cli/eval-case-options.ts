import { PROFILE, text, type OptionSpec } from "./options.js";

/** `agboss generate eval-case`'s own options (#396 PR 8): the suite and the kept execution. */
export const EVAL_CASE_OPTIONS: readonly OptionSpec[] = [
  text("suite", "<name>", "eval-case: the eval suite to add the case to (optional with one)"),
  text("from-execution", "<executionId>", "eval-case: the kept execution the case is drafted from"),
  text("tenant", "<id>", "eval-case: the execution's tenant, when two tenants have the id"),
  PROFILE,
];
