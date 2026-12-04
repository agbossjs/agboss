import { relative } from "node:path";
import type { Class } from "@agboss/core";
import type { SurfaceContext } from "@agboss/core/internal";
import { componentDigestsOf, type ComponentDigest } from "../analysis/source-digest.js";
import { openSourceProject } from "../analysis/source-project.js";

/** A context that also tells how far the analyzer could vouch for a class's digest (#863). */
export interface SourceContext extends SurfaceContext {
  /** `complete`: the closure holds every symbol; `incomplete`: a dynamic import may hide code; `unknown`: the project holds no such component. */
  readonly closureOf: (cls: Class) => "complete" | "incomplete" | "unknown";
}

/**
 * The digest a context gives a class: the source closure of the component, by its class name — the
 * project opened from the application's file, and only when a surface asks for one.
 */
export function contextOf(root: string, application: string): SourceContext {
  let digests: ReadonlyMap<string, ComponentDigest> | undefined;
  const digestsOf = (): ReadonlyMap<string, ComponentDigest> => {
    digests ??= componentDigestsOf(
      openSourceProject({ root, files: [relative(root, application)] }),
    );
    return digests;
  };
  return {
    sourceDigestOf: (cls) => digestsOf().get(cls.name)?.digest,
    closureOf: (cls) => {
      const found = digestsOf().get(cls.name);
      if (found === undefined) return "unknown";
      return found.complete ? "complete" : "incomplete";
    },
  };
}
