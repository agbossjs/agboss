import { createHash } from "node:crypto";
import { relative } from "node:path";
import type { Class } from "@agboss/core";
import type { SurfaceContext } from "@agboss/core/internal";
import { closureOfStatement } from "../analysis/closure.js";
import { normalizedClosureText } from "../analysis/closure-text.js";
import { componentsOf } from "../analysis/components.js";
import { componentDigestsOf, type ComponentDigest } from "../analysis/source-digest.js";
import type { SourceProject } from "../analysis/source-project.js";
import { openProjectSource } from "../cli/project-source.js";
import { opaqueOf } from "./source-digest/opaque.js";

/** A context that also tells how far the analyzer could vouch for a class's digest (#863). */
export interface SourceContext extends SurfaceContext {
  /** The digest of a component's source with its closure; none for a class the project does not hold (or holds twice). */
  readonly sourceDigestOf: (cls: Class) => string | undefined;
  /** `complete`: the closure holds every symbol; `incomplete`: a dynamic import may hide code; `unknown`: the project holds no such component. */
  readonly closureOf: (cls: Class) => "complete" | "incomplete" | "unknown";
  /**
   * The digest of a suite class with its closure, a component of the system under test left as its marker, as the source digest of
   * the gate takes it (#1467, decision 123): what an inline hook or predicate of the suite is digested with.
   */
  readonly suiteClosureOf: (cls: Class) => string | undefined;
}

/**
 * The digest of every `@EvalSuite` class of a project with its closure, the boundary of a component the source digest has. A name
 * two classes share has none, and neither has a closure that may miss code: the rules of a component's digest (#1466).
 */
function suiteClosuresOf(project: SourceProject): ReadonlyMap<string, string> {
  const components = componentsOf(project);
  const suites = components.filter((one) => one.decorator === "EvalSuite");
  const { walk } = opaqueOf(project, components, new Set(suites.map((one) => one.file)));
  const found = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const one of suites) {
    const closure = closureOfStatement(project, one.declaration, walk);
    if (found.has(one.className)) ambiguous.add(one.className);
    if (closure.complete)
      found.set(
        one.className,
        createHash("sha256").update(normalizedClosureText(closure)).digest("hex"),
      );
    else ambiguous.add(one.className);
  }
  for (const name of ambiguous) found.delete(name);
  return found;
}

/**
 * The digest a context gives a class: the source closure of the component, by its class name — the
 * project opened from the application's file, and only when a surface asks for one.
 */
export function contextOf(root: string, application: string): SourceContext {
  let project: SourceProject | undefined;
  let digests: ReadonlyMap<string, ComponentDigest> | undefined;
  let suites: ReadonlyMap<string, string> | undefined;
  const projectOf = (): SourceProject =>
    (project ??= openProjectSource({ root, files: [relative(root, application)] }));
  const digestsOf = (): ReadonlyMap<string, ComponentDigest> =>
    (digests ??= componentDigestsOf(projectOf()));
  return {
    sourceDigestOf: (cls) => digestsOf().get(cls.name)?.digest,
    suiteClosureOf: (cls) => (suites ??= suiteClosuresOf(projectOf())).get(cls.name),
    closureOf: (cls) => {
      const found = digestsOf().get(cls.name);
      if (found === undefined) return "unknown";
      return found.complete ? "complete" : "incomplete";
    },
  };
}
