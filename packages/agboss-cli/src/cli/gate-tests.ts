import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { openProjectSource } from "./project-source.js";
import { coverageOf, type ComponentCoverage } from "../analysis/test-coverage.js";
import { testFilesOf } from "../analysis/test-files.js";
import type { CheckProblem } from "./check-problems.js";
import type { GateDataTarget } from "./gate-check.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/**
 * The test-presence check of the project gate (#997): every component the application reaches that
 * has code of its own has a test with an assertion, read from the source — nothing is run, and `check`
 * keeps its verdict whatever the tests are. A project turns it on in `gates.yaml` (`tests: { required:
 * true }`, or `tests: required` of a trigger); one that declared none is told nothing. It tells that
 * a test exists and is not empty, not that it is good.
 */

/** Whether the policy asks for the test contract at this trigger. */
export const testsRequired = (policy: GatesPolicy, trigger: Trigger): boolean =>
  policy.tests?.required === true || policy.gates?.[trigger]?.tests === "required";

/** The folder of the nearest `package.json` above the file; undefined when there is none. */
function projectRootOf(file: string): string | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

const HINT = "npx agboss generate test --missing writes drafts; fill their assertions";

const MESSAGES: Readonly<Record<string, readonly [string, string]>> = {
  missing: ["test.missing", "no test references it"],
  incomplete: [
    "test.incomplete",
    "its tests are todo, skipped, without an assertion or marked .only",
  ],
  "needs-test-agent": [
    "test.agent-needs-test-agent",
    "an agent with tools, knowledge, judges, guardrails, memory, files or a structured output is tested with testAgent",
  ],
};

/** The coverage of every component the application reaches, for the report and the generators. */
export function projectCoverage(applicationFile: string): readonly ComponentCoverage[] {
  const root = projectRootOf(applicationFile);
  return root === undefined ? [] : coverageIn(root, applicationFile);
}

/** The coverage of the project at `root`, read from the application's file. */
function coverageIn(root: string, applicationFile: string): readonly ComponentCoverage[] {
  const start = relative(root, applicationFile).split(sep).join("/");
  const tests = testFilesOf(root);
  const project = openProjectSource({ root, files: [start, ...tests] });
  return coverageOf(project, start, tests);
}

/** `[test.missing]`, `[test.incomplete]`, `[test.agent-needs-test-agent]`, one per component. */
export function testPresenceProblems({
  context,
  applicationFile,
}: GateDataTarget): Promise<readonly CheckProblem[]> {
  const root = projectRootOf(applicationFile);
  if (root === undefined) return Promise.resolve([]);
  const shown = (file: string): string => relative(context.io.cwd, resolve(root, file));
  return Promise.resolve(
    coverageIn(root, applicationFile).flatMap((one) => {
      const row = MESSAGES[one.status];
      return row === undefined
        ? []
        : [
            {
              file: shown(one.file),
              line: one.line,
              code: row[0],
              message: `${one.className} (${one.kind}): ${row[1]} — ${HINT}`,
            },
          ];
    }),
  );
}
