import { baseNearestRootOf, baseProjectOf, baseTrustRootsOf, fromTop } from "./base-project.js";
import type { CheckProblem } from "./check-problems.js";
import type { GateCheckTarget } from "./gate-check.js";

/** The base names no application: the head's root must be the base's own project root, or the one folder the base keeps trust files in. */
export function unnamedBaseProblems(
  context: GateCheckTarget["context"],
  ref: string,
  headRoot: string,
): readonly CheckProblem[] {
  const roots = baseTrustRootsOf(context.io.cwd, ref);
  const own = baseNearestRootOf(context.io.cwd, ref);
  if (roots.length === 0 || (roots.includes(headRoot) && (headRoot === own || roots.length === 1)))
    return [];
  return [
    {
      file: "package.json",
      code: "eval.application-moved",
      message: `cannot determine the base branch's project (it names no application) and the project root of this branch (${headRoot || "."}) is not the base's own project root (${own || "."}) nor the only place it keeps a registry or a ledger; refusing`,
    },
  ];
}

/** A change of the application path or the project root is itself a gated policy change: it is refused, not followed. */
export function movedProjectProblems(
  context: GateCheckTarget["context"],
  ref: string | undefined,
  root: string,
  applicationFile: string,
): readonly CheckProblem[] {
  if (ref === undefined) return [];
  const base = baseProjectOf(context.io.cwd, ref);
  const now = {
    application: fromTop(context.io.cwd, applicationFile),
    root: fromTop(context.io.cwd, root),
  };
  if (base === undefined) return unnamedBaseProblems(context, ref, now.root);
  if (base.application === now.application && base.root === now.root) return [];
  return [
    {
      file: base.application,
      code: "eval.application-moved",
      message: `the base branch's application is ${base.application} (project ${base.root || "."}) and this branch's is ${now.application} (project ${now.root || "."}): moving the application or the project root changes where the approvals are read, so it needs a person's review, not a signature of this branch`,
    },
  ];
}
