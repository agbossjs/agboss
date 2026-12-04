import ts from "typescript";
import type { ClosureOptions } from "../../analysis/closure-types.js";
import { frameworkImportOf, type SourceComponent } from "../../analysis/components.js";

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
  /** How every closure of the digest is walked: the boundary, what may be done with a component, and whole files. */
  readonly walk: ClosureOptions;
}

/** The properties a bare class may be the value of: the places a case or a suite names a component. */
const SLOTS: ReadonlySet<string> = new Set([
  "start",
  "finish",
  "target",
  "agent",
  "tool",
  "server",
  "rag",
  "route",
  "judges",
  "forbidden",
  "modelProvider",
]);
const LISTS: ReadonlySet<string> = new Set(["judges", "forbidden"]);

const isTransparent = (node: ts.Node): boolean =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node);

/** The expression an identifier is the value of, with the casts around it taken off, and whether it stood in a list. */
function placeOf(id: ts.Identifier): { readonly node: ts.Node; readonly inList: boolean } {
  let node: ts.Node = id;
  while (isTransparent(node.parent)) node = node.parent;
  const inList = ts.isArrayLiteralExpression(node.parent);
  if (inList) node = node.parent;
  while (isTransparent(node.parent)) node = node.parent;
  return { node, inList };
}

/** Whether a call is one of the framework's (`toolCall(Tool, …)`, `answerPause(Target, …)`): its class arguments are names. */
const isFrameworkCall = (node: ts.Node): boolean =>
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  frameworkImportOf(node.getSourceFile(), node.expression.text) !== undefined;

/** The name of the property a bare class is the value of; none when it is the value of none. */
function slotNameOf(node: ts.Node, id: ts.Identifier): string | undefined {
  const slot = node.parent;
  if (ts.isPropertyAssignment(slot) && slot.initializer === node) return slot.name.getText();
  return ts.isShorthandPropertyAssignment(slot) && slot.name === id ? id.text : undefined;
}

/** Where an identifier is no use of a component at all: a type, an import, an export specifier. */
const isErasedUse = (id: ts.Identifier): boolean =>
  ts.findAncestor(id, (one) => ts.isTypeNode(one) && !ts.isExpressionWithTypeArguments(one)) !==
    undefined ||
  ts.isImportSpecifier(id.parent) ||
  ts.isExportSpecifier(id.parent);

/**
 * Whether a component's name may stand where an identifier of it stands: in a type, in an import, as the value of a slot a suite
 * or a case names a component in (`start`, `agent`, `judges: [A]`), or as an argument of a framework helper. Anything else —
 * `Tool.validate(x)`, `Agent.EXPECTED`, `new Agent()` — uses what the digest does not hold.
 */
export function isBareName(id: ts.Identifier): boolean {
  if (isErasedUse(id)) return true;
  const { node, inList } = placeOf(id);
  const slot = node.parent;
  if (ts.isCallExpression(slot) && slot.arguments.includes(node as ts.Expression))
    return !inList && isFrameworkCall(slot);
  const name = slotNameOf(node, id);
  return name !== undefined && SLOTS.has(name) && (!inList || LISTS.has(name));
}

/** The marker of a component class: `component:<Decorator>:<ClassName>`. */
export const markerOf = (component: SourceComponent): string =>
  `component:${component.decorator}:${component.className}`;

/** The decorator a marker was made of, `Judge` for `component:Judge:Refunds`. */
export const decoratorOfMarker = (marker: string): string => marker.split(":")[1] ?? "";

export function opaqueOf(all: readonly SourceComponent[]): Opaque {
  const byDeclaration = new Map<ts.Node, SourceComponent[]>();
  for (const one of all)
    byDeclaration.set(one.declaration, [...(byDeclaration.get(one.declaration) ?? []), one]);
  const components = new Map<string, SourceComponent>();
  const ambiguous = new Set<string>();
  const suites = new Set<ts.Node>(
    all.filter((one) => one.decorator === "EvalSuite").map((one) => one.declaration),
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
    opaqueUse: isBareName,
    // a suite's class is its own items' text, each of its own digests
    wholeFiles: { leave: (statement) => suites.has(statement) },
  };
  return { boundary, components, ambiguous, walk };
}
