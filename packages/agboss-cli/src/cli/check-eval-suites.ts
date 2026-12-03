import { relative } from "node:path";
import { ConfigError, type Class } from "@agboss/core";
import {
  checkEvalSuite,
  evalSuiteWarningsOf,
  loadEvalSuites,
  type FoundEvalSuite,
} from "@agboss/core/internal";
import type { CheckProblem } from "./check-problems.js";
import { loadOptions, type CommandContext } from "./context.js";

/**
 * Loop 0 of the eval pipeline (#396 PR 2, S5): `agboss check` finds the application's
 * `eval-suites/*.eval-suite.ts` and assembles each on it, as `agboss eval run` would before running
 * anything — its rules (`[eval.unknown-start]`, `[eval.duplicate-case]`, `[eval.judge-wrong-output]`,
 * a judge's own) and its cases' values (`eval.case-invalid`), each a problem of the suite's file.
 * A suite that assembles may warn (`[judge.same-model-family]`, #396 PR 5): a warning of the
 * language, an error only where the project's policy says so (#1464).
 */

/** What the check found: whether the application has suites, and their problems. */
export interface EvalSuitesCheck {
  readonly suites: number;
  readonly problems: readonly CheckProblem[];
  readonly warnings: readonly CheckProblem[];
}

const RULE_CODE = /^\[([\w.-]+)\]\s*/;

export function problemsOf(file: string, error: unknown): CheckProblem[] {
  if (error instanceof ConfigError.GraphRules)
    return error.violations.map((found) => ({ file, code: found.code, message: found.message }));
  if (error instanceof ConfigError.EvalCase) {
    const { issues, suite } = error;
    if (issues === undefined)
      return [{ file, code: ConfigError.EvalCase.code, message: error.message }];
    return issues.map((issue) => ({
      file,
      code: ConfigError.EvalCase.code,
      message: `${suite ?? ""}: case "${issue.case}": ${issue.path} — ${issue.reason}`,
    }));
  }
  if (
    error instanceof ConfigError.Component ||
    error instanceof ConfigError.Prompt ||
    error instanceof ConfigError.NoDefaultRouter
  ) {
    const code = RULE_CODE.exec(error.message)?.[1] ?? "workflow.assembly";
    return [{ file, code, message: error.message.replace(RULE_CODE, "") }];
  }
  throw error;
}

/** One suite's findings: its problems, or — when it assembles — its warnings. */
interface SuiteFindings {
  readonly problems: readonly CheckProblem[];
  readonly warnings: readonly CheckProblem[];
}

function findingsOfSuite(
  context: CommandContext,
  application: Class,
  found: FoundEvalSuite,
): SuiteFindings {
  // from the working directory when the suite is under it, else its absolute path
  const shown = relative(context.io.cwd, found.file);
  const file = shown.startsWith("..") ? found.file : shown;
  try {
    checkEvalSuite(application, found.suite);
  } catch (error) {
    return { problems: problemsOf(file, error), warnings: [] };
  }
  const warnings = evalSuiteWarningsOf(application, found.suite).map((warning) => ({
    file,
    code: warning.code,
    message: warning.message,
  }));
  return { problems: [], warnings };
}

/** Every suite of the application, checked. */
export async function evalSuiteProblems(
  context: CommandContext,
  application: Class,
): Promise<EvalSuitesCheck> {
  const suites = await loadEvalSuites(application, loadOptions(context));
  const findings = suites.map((found) => findingsOfSuite(context, application, found));
  return {
    suites: suites.length,
    problems: findings.flatMap((found) => found.problems),
    warnings: findings.flatMap((found) => found.warnings),
  };
}
