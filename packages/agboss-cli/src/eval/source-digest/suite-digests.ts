import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { MAX_DATASET_RECORDS, sha256Hex } from "@agboss/core/internal";
import { present } from "../../analysis/present.js";
import type { SourceComponent } from "../../analysis/components.js";
import { closureOfNodes, closureOfStatement, type NodesClosure } from "../../analysis/closure.js";
import { normalizedClosureText } from "../../analysis/closure-text.js";
import { normalizedTextOf } from "../../analysis/normalize.js";
import { fileLine } from "./data-files.js";
import { datasetCasesOf, datasetPathsOf } from "./dataset-digests.js";
import {
  fileFromOf,
  hasUnwrittenKeys,
  inlineCasesOf,
  propertyOf,
  stringOf,
  unwrapped,
  valueOf,
  type InlineCase,
} from "./suite-options.js";
import { LIMITS, problemOf, type Run } from "./types.js";
import { deferUnvouched } from "./unvouched.js";

/**
 * The source digest of a suite's policy and of its cases (#1467, rules 2 and 3). The policy is the suite class and the fields of
 * its decorator but its cases; each case written out in the source has a digest of its own, so a case added on a branch, or two
 * branches that add different cases, change no other item. A suite whose cases are not written out (computed, spread) gives every
 * case the digest of the whole class: the safe side, with no interpreter.
 */

/** One suite found in the source. */
export interface SuiteSource {
  readonly component: SourceComponent;
  readonly options: ts.ObjectLiteralExpression;
  readonly name: string;
  /** The absolute path of the suite's file. */
  readonly path: string;
}

const digestOf = (prefix: string, parts: readonly string[]): string =>
  sha256Hex([prefix, ...parts].join("\n"));

/** Notes what a closure reached: its files are syntax-checked, its judges are looked for beside this suite. */
function note(run: Run, suite: SuiteSource, closure: NodesClosure, itemId: string): NodesClosure {
  for (const file of closure.files) run.files.add(file);
  for (const marker of closure.opaque) {
    run.judgeDirs.set(marker, (run.judgeDirs.get(marker) ?? new Set()).add(dirname(suite.path)));
    if (run.opaque.ambiguous.has(marker))
      problemOf(run, suite.component.file, `${marker}: two classes of this name are referenced`);
  }
  deferUnvouched(run, itemId, closure);
  return closure;
}

/** The tool cassette a suite names, as a digest line; none for a suite that names none. */
function toolCassetteLine(run: Run, suite: SuiteSource): string | undefined {
  const { component, options, path } = suite;
  if (propertyOf(options, "toolCassette") === undefined) return undefined;
  const literal = stringOf(valueOf(options, "toolCassette"));
  if (literal === undefined) {
    problemOf(run, component.file, "toolCassette is not a string literal");
    return undefined;
  }
  return fileLine(run, component.file, "toolCassette", join(dirname(path), literal));
}

/** The model cassette a suite names, found by the core's own rule (`<name>.cassette.json` in `dir`, the suite's name by default). */
function modelCassetteLine(run: Run, suite: SuiteSource): string | undefined {
  const { component, options, path } = suite;
  if (propertyOf(options, "modelCassette") === undefined) return undefined;
  const written = valueOf(options, "modelCassette");
  const object = written === undefined ? undefined : unwrapped(written);
  if (object === undefined || !ts.isObjectLiteralExpression(object) || hasUnwrittenKeys(object)) {
    problemOf(run, component.file, "modelCassette is not an object literal of literals");
    return undefined;
  }
  const name = stringOf(valueOf(object, "name")) ?? suite.name;
  const dir = stringOf(valueOf(object, "dir")) ?? "__cassettes__";
  const file = resolve(dirname(path), dir, `${name}.cassette.json`);
  return fileLine(run, component.file, "modelCassette", file);
}

/** The files every case of a suite reads: its cassettes, as digest lines. */
const cassetteLines = (run: Run, suite: SuiteSource): readonly string[] =>
  [toolCassetteLine(run, suite), modelCassetteLine(run, suite)].flatMap((one) =>
    one === undefined ? [] : [one],
  );

/** The nodes of a suite's policy: its decorator's fields but the cases, the class body and heritage, and its other decorators. */
function policyNodes(suite: SuiteSource): readonly ts.Node[] {
  const { declaration, decoratorNode } = suite.component;
  const fields = suite.options.properties.filter((one) => {
    const named =
      propertyOf(suite.options, "cases") === one || propertyOf(suite.options, "casesFrom") === one;
    return !named;
  });
  // the class of a suite has its decorator
  const others = present(ts.getDecorators(declaration)).filter((one) => one !== decoratorNode);
  // `export` is part of the policy: a class the loader takes for a suite is one that is exported
  const modifiers = ts.getModifiers(declaration) ?? [];
  return [
    ...modifiers,
    ...fields,
    ...declaration.members,
    ...(declaration.heritageClauses ?? []),
    ...others,
  ];
}

function policyDigest(run: Run, suite: SuiteSource, cassettes: readonly string[]): string {
  const nodes = policyNodes(suite);
  const closure = note(
    run,
    suite,
    closureOfNodes(run.project, nodes, run.opaque.walk),
    `suite-policy:${suite.name}`,
  );
  return digestOf("suite-policy", [
    ...nodes.map(normalizedTextOf),
    normalizedClosureText(closure),
    ...cassettes,
  ]);
}

/** One case written out: its text, what it reads, the files it names, the suite's cassettes. */
function caseDigest(
  run: Run,
  suite: SuiteSource,
  one: InlineCase,
  cassettes: readonly string[],
): string {
  const closure = note(
    run,
    suite,
    closureOfNodes(run.project, [one.node], run.opaque.walk),
    `case:${suite.name}/${one.name}`,
  );
  const given = fileFromOf(one.node);
  if (given.dynamic)
    problemOf(
      run,
      suite.component.file,
      `a case of ${suite.name} names a fileFrom path that is not a string literal`,
    );
  const attachments = given.paths.map((path) =>
    fileLine(run, suite.component.file, `file:${path}`, resolve(dirname(suite.path), path)),
  );
  return digestOf("case", [
    normalizedTextOf(one.node),
    normalizedClosureText(closure),
    ...attachments,
    ...cassettes,
  ]);
}

/** Every case of a suite the source does not write out: the whole class, once. */
function dynamicDigest(run: Run, suite: SuiteSource, cassettes: readonly string[]): string {
  const closure = closureOfStatement(run.project, suite.component.declaration, run.opaque.walk);
  const noted = note(run, suite, closure, `suite-cases:${suite.name}`);
  return digestOf("suite", [normalizedClosureText(noted), ...cassettes]);
}

/** Records the digests of the records of the datasets a suite names (`casesFrom`); false when they cannot be vouched for. */
function digestDataset(run: Run, suite: SuiteSource, cassettes: readonly string[]): boolean {
  const written = valueOf(suite.options, "casesFrom");
  if (propertyOf(suite.options, "casesFrom") === undefined) return true;
  const paths = written === undefined ? undefined : datasetPathsOf(written);
  if (paths === undefined) {
    problemOf(
      run,
      suite.component.file,
      `${suite.name}: casesFrom is not a string literal or a list of them`,
    );
    return false;
  }
  const records = datasetCasesOf(run, {
    file: suite.component.file,
    suitePath: suite.path,
    paths,
    cassettes,
    limit: MAX_DATASET_RECORDS,
  });
  for (const one of records ?? []) run.items.set(`case:${suite.name}/${one.name}`, one.digest);
  return records !== undefined;
}

/** Records the digests of one suite: its policy, and its cases. */
export function digestSuite(run: Run, suite: SuiteSource): void {
  run.files.add(suite.component.file);
  const cassettes = cassetteLines(run, suite);
  run.items.set(`suite-policy:${suite.name}`, policyDigest(run, suite, cassettes));
  if (!digestDataset(run, suite, cassettes)) return;
  const cases = inlineCasesOf(suite.options);
  if (cases !== undefined && cases.length > LIMITS.cases) {
    problemOf(
      run,
      suite.component.file,
      `${suite.name} has ${String(cases.length)} cases written out, more than the ${String(LIMITS.cases)} the gate reads`,
    );
    return;
  }
  if (cases === undefined) run.dynamicSuites.set(suite.name, dynamicDigest(run, suite, cassettes));
  else
    for (const one of cases) {
      const id = `case:${suite.name}/${one.name}`;
      if (run.items.has(id))
        problemOf(
          run,
          suite.component.file,
          `${suite.name} has a case ${one.name} in its dataset and in its source`,
        );
      run.items.set(id, caseDigest(run, suite, one, cassettes));
    }
}
