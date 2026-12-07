import { posix } from "node:path";
import type { ComponentKind } from "@agboss/core";
import { componentsOf } from "./components.js";
import { reachableFiles } from "./module-graph.js";
import type { SourceProject } from "./source-project.js";
import { countsOf, type TestCounts } from "./test-files.js";
import { referencesOf } from "./test-references.js";
import {
  agentNeedsTestAgent,
  kindOf,
  lineOf,
  needsTest,
  subclassComponents,
  type Candidate,
} from "./test-needs.js";

/**
 * Which in-project component has a test (#997, wave 1b): read from the source, `$0`, nothing run.
 * A component is covered when a test file references its class and holds a test with an
 * assertion — it tells that a test exists and is not empty, not that it is good. A file of only
 * `todo`s, an unconditional `skip`, a test with no assertion, or any `.only` is not a test.
 */

/** The state of one component. */
export type CoverageStatus =
  /** A valid test references it. */
  | "covered"
  /** No test file references it. */
  | "missing"
  /** Only a file of todos, skips or assertion-free tests references it. */
  | "incomplete"
  /** It needs `testAgent` and only other kinds of tests reference it. */
  | "needs-test-agent"
  /** A declaration with nothing to run: no test is asked for. */
  | "exempt";

/** One component and the tests that cover it. */
export interface ComponentCoverage {
  readonly file: string;
  readonly line: number;
  readonly className: string;
  readonly kind: ComponentKind;
  /** The decorator (or the abstract class) that makes it a component. */
  readonly decorator: string;
  readonly status: CoverageStatus;
  /** The valid test files that reference it. */
  readonly tests: readonly string[];
}

/** What a test file holds, and what it references. */
interface TestFileFacts extends TestCounts {
  readonly path: string;
  /** `file#Class` of every class the file (or a helper it imports) references. */
  readonly references: ReadonlySet<string>;
}

/** A test file's facts: its tests, and what it references. */
function factsOf(
  project: SourceProject,
  path: string,
  componentFiles: ReadonlySet<string>,
): TestFileFacts | undefined {
  const file = project.sourceFile(path);
  if (file === undefined) return undefined;
  return { path, ...countsOf(file), references: referencesOf(project, path, componentFiles) };
}

/** The coverage of every component the application reaches. */
export function coverageOf(
  project: SourceProject,
  applicationFile: string,
  testFiles: readonly string[],
): readonly ComponentCoverage[] {
  const reached = reachableFiles(project, applicationFile);
  const decorated = componentsOf(project).filter((one) => reached.includes(one.file));
  const components = [...decorated, ...subclassComponents(project, reached)];
  const componentFiles = new Set(components.map((one) => one.file));
  const facts = testFiles.flatMap((path) => factsOf(project, path, componentFiles) ?? []);
  const workflowStarts = (workflow: Candidate): Set<string> =>
    new Set(
      reachableFiles(project, workflow.file).flatMap((path) =>
        components
          .filter((one) => one.file === path && one.decorator === "WorkflowStart")
          .map((one) => `${one.file}#${one.className}`),
      ),
    );
  return components.map((component): ComponentCoverage => {
    const id = `${component.file}#${component.className}`;
    const base = {
      file: component.file,
      line: lineOf(component),
      className: component.className,
      kind: kindOf(component),
      decorator: component.decorator,
    };
    if (!needsTest(component)) return { ...base, status: "exempt", tests: [] };
    const ids =
      component.decorator === "Workflow"
        ? new Set([id, ...workflowStarts(component)])
        : new Set([id]);
    const referencing = facts.filter((one) =>
      [...ids].some((target) => one.references.has(target)),
    );
    const valid = referencing.filter((one) => one.real > 0 && !one.hasOnly);
    const tests = valid.map((one) => one.path);
    if (valid.length === 0)
      return { ...base, status: referencing.length === 0 ? "missing" : "incomplete", tests };
    if (
      component.decorator === "Agent" &&
      agentNeedsTestAgent(component) &&
      !valid.some((one) => one.callsTestAgent)
    )
      return { ...base, status: "needs-test-agent", tests };
    return { ...base, status: "covered", tests };
  });
}

/** The path a test of a source file would have beside it: `a/b.tool.ts` → `a/b.tool.test.ts`. */
export const siblingTestOf = (path: string): string =>
  posix.join(posix.dirname(path), `${posix.basename(path).replace(/\.ts$/u, "")}.test.ts`);
