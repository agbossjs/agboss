import { createHash } from "node:crypto";
import { closureOfStatement, normalizedClosureText } from "./closure.js";
import { componentsOf } from "./components.js";
import type { SourceProject } from "./source-project.js";

/**
 * The digest of a component's source (#1466, decisions 50 and 80 of #1453): the normalized text of the
 * component's declaration and of the closure of the in-project symbols it uses, from the shared analyzer
 * (#997) — reformatting, comments and moving a helper to another file change nothing; a changed token
 * does. The build manifest (#1461) and the eval cache key (#863) read the same digest. A closure that may
 * miss code (a dynamic `import()` with a computed argument) is marked in the digest itself, so it can
 * never equal one of a closure that is complete.
 */

/** The digest of one component's closure. */
export interface ComponentDigest {
  readonly className: string;
  readonly file: string;
  readonly digest: string;
  /** False when the closure may miss code: the surface reports it. */
  readonly complete: boolean;
}

/** The digest of every component class of a project, by class name. A name two classes share is left out (ambiguous: fail closed, no digest). */
export function componentDigestsOf(project: SourceProject): ReadonlyMap<string, ComponentDigest> {
  const found = new Map<string, ComponentDigest>();
  const ambiguous = new Set<string>();
  for (const component of componentsOf(project)) {
    if (found.has(component.className)) ambiguous.add(component.className);
    const closure = closureOfStatement(project, component.declaration);
    const text = `${closure.complete ? "" : "incomplete\n"}${normalizedClosureText(closure)}`;
    found.set(component.className, {
      className: component.className,
      file: component.file,
      digest: createHash("sha256").update(text).digest("hex"),
      complete: closure.complete,
    });
  }
  for (const name of ambiguous) found.delete(name);
  return found;
}
