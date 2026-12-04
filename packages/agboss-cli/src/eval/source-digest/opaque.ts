import ts from "typescript";
import type { ClosureOptions } from "../../analysis/closure-types.js";
import type { SourceComponent } from "../../analysis/components.js";
import type { SourceProject } from "../../analysis/source-project.js";
import { vouchOf } from "./grammar.js";

/**
 * The opaque component boundary of the source digest (#1467, rule 1): a reference to a component class — an agent, a workflow, a
 * tool, a judge… — is a marker in the digest, not its body. A fix in the code under test is what a pull request is for, and it
 * must not ask for a signature over every suite that runs it. A suite (`@EvalSuite`) and a stub (`@Injectable`) are the suites'
 * own and are followed in full, as are the plain classes, functions, constants and helpers of every file.
 */

const FOLLOWED: ReadonlySet<string> = new Set(["EvalSuite", "Injectable"]);

/** The boundary and what it met. */
export interface Opaque {
  readonly boundary: (statement: ts.Statement) => string | undefined;
  /** The component of each marker the boundary returned. */
  readonly components: ReadonlyMap<string, SourceComponent>;
  /** Markers two different classes of one name made: which one a marker names is not known. */
  readonly ambiguous: ReadonlySet<string>;
  /** How every closure of the digest is walked: the boundary, the grammar every node is held to, and whole files. */
  readonly walk: ClosureOptions;
}

/** The marker of a component class: `component:<Decorator>:<ClassName>`. */
export const markerOf = (component: SourceComponent): string =>
  `component:${component.decorator}:${component.className}`;

/** The decorator a marker was made of, `Judge` for `component:Judge:Refunds`. */
export const decoratorOfMarker = (marker: string): string => marker.split(":")[1] ?? "";

export function opaqueOf(
  project: SourceProject,
  all: readonly SourceComponent[],
  suiteFiles: ReadonlySet<string>,
): Opaque {
  const byDeclaration = new Map<ts.Node, SourceComponent[]>();
  for (const one of all)
    byDeclaration.set(one.declaration, [...(byDeclaration.get(one.declaration) ?? []), one]);
  const components = new Map<string, SourceComponent>();
  const ambiguous = new Set<string>();
  // only a suite class of a suite file is left out of a file's sweep: its own digests cover it there; anywhere else it is code
  const suites = new Set<ts.Node>(
    all
      .filter((one) => one.decorator === "EvalSuite" && suiteFiles.has(one.file))
      .map((one) => one.declaration),
  );
  const boundary = (statement: ts.Statement): string | undefined => {
    const found = byDeclaration.get(statement);
    const [first] = found ?? [];
    if (first === undefined || found?.some((one) => FOLLOWED.has(one.decorator)) === true)
      return undefined;
    const marker = markerOf(first);
    const known = components.get(marker);
    if (known !== undefined && known.declaration !== first.declaration) ambiguous.add(marker);
    components.set(marker, first);
    return marker;
  };
  const walk: ClosureOptions = {
    opaque: boundary,
    vouch: vouchOf(project, boundary),
    // a suite's class is its own items' text, each of its own digests
    wholeFiles: { leave: (statement) => suites.has(statement) },
  };
  return { boundary, components, ambiguous, walk };
}
