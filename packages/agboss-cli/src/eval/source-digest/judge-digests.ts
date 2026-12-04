import { dirname, join, resolve } from "node:path";
import { judgeFixturesPartOf, resolvedName, sha256Hex } from "@agboss/core/internal";
import { present } from "../../analysis/present.js";
import { closureOfStatement } from "../../analysis/closure.js";
import { normalizedClosureText } from "../../analysis/closure-text.js";
import type { SourceComponent } from "../../analysis/components.js";
import { dataFileOf, fileLine } from "./data-files.js";
import {
  decoratorOptionsOf,
  promptFilesOf,
  propertyOf,
  stringOf,
  valueOf,
} from "./suite-options.js";
import { decoratorOfMarker } from "./opaque.js";
import { problemOf, type Run } from "./types.js";
import { deferUnvouched } from "./unvouched.js";

/**
 * The source digest of a judge (#1467, rule 5): the judge's class with the code it uses, the prompt files its `prompt` names and
 * its fixtures file. Only the judges the suites' closures reach are digested; a judge's own code is its own item, so a suite never
 * follows into it.
 */

/** The judge's name as the ledger knows it: the literal `name`, else the class name in kebab-case. */
function judgeNameOf(run: Run, component: SourceComponent): string | undefined {
  const options = decoratorOptionsOf(component.decoratorNode);
  if (options === undefined) {
    problemOf(
      run,
      component.file,
      `${component.className}: @Judge is not called with an object literal, so its name is not known`,
    );
    return undefined;
  }
  const written = propertyOf(options, "name");
  if (written === undefined) return resolvedName(undefined, { name: component.className });
  const literal = stringOf(valueOf(options, "name"));
  if (literal === undefined)
    problemOf(
      run,
      component.file,
      `${component.className}: the judge's name is not a string literal`,
    );
  return literal;
}

/** The prompt files of a judge as digest lines. */
function promptLines(run: Run, component: SourceComponent): readonly string[] {
  // a judge whose options are no object literal has no name: it never gets here
  const options = present(decoratorOptionsOf(component.decoratorNode));
  const written = valueOf(options, "prompt");
  if (written === undefined) return [];
  const files = promptFilesOf(written);
  if (files === undefined) {
    problemOf(
      run,
      component.file,
      `${component.className}: the prompt is not written out as paths and inline texts, so its files cannot be told`,
    );
    return [];
  }
  const from = dirname(resolve(run.project.root, component.file));
  return files.map((path) => fileLine(run, component.file, `prompt:${path}`, resolve(from, path)));
}

/** The fixtures part beside every suite that names the judge: one set, or a problem. */
function fixturesLine(
  run: Run,
  component: SourceComponent,
  name: string,
  dirs: ReadonlySet<string>,
): string {
  const parts = new Set<string>();
  // the folders are in the order of the suites, which is the order of their paths
  for (const dir of dirs) {
    const found = dataFileOf(run, join(dir, "judges", `${name}.fixtures.jsonl`));
    if (found.kind === "absent") parts.add("absent");
    else if (found.kind === "unsafe")
      problemOf(run, component.file, `judges/${name}.fixtures.jsonl ${found.reason}`);
    else
      try {
        parts.add(judgeFixturesPartOf(found.bytes.toString("utf8")));
      } catch {
        problemOf(run, component.file, `judges/${name}.fixtures.jsonl is not JSON lines`);
      }
  }
  if (parts.size > 1)
    problemOf(
      run,
      component.file,
      `judge ${name} has different fixtures files in different suites: a judge is one signed item with one set of fixtures`,
    );
  return `fixtures:${[...parts].sort().join(",")}`;
}

/** Records the digest of every judge the suites reached. */
export function digestJudges(run: Run): void {
  for (const [marker, dirs] of run.judgeDirs) {
    if (decoratorOfMarker(marker) !== "Judge") continue;
    // a marker the suites met is a component the boundary found
    const component = present(run.opaque.components.get(marker));
    const name = judgeNameOf(run, component);
    if (name === undefined) continue;
    const closure = closureOfStatement(run.project, component.declaration, run.opaque.walk);
    for (const file of closure.files) run.files.add(file);
    deferUnvouched(run, `judge:${name}`, closure);
    if (run.items.has(`judge:${name}`))
      problemOf(run, component.file, `two judges are named ${name}`);
    run.items.set(
      `judge:${name}`,
      sha256Hex(
        [
          "judge",
          normalizedClosureText(closure),
          ...promptLines(run, component),
          fixturesLine(run, component, name, dirs),
        ].join("\n"),
      ),
    );
  }
}
