import ts from "typescript";

/**
 * Reads a source for the writes of a run's record (#1850), as code and not as text: a call of one of the record repository's
 * writing methods, and any other use of their names (one kept in a variable, bound, or taken out of the store).
 */

const NAMED: ReadonlySet<string> = new Set([
  "completeIfStatus",
  "completeUnlessInterrupted",
  "completeUnderLease",
  "appendIfRunAbsent",
]);
/** Names that other things have too: writes of a record unless called on one of these. */
const COMMON: ReadonlySet<string> = new Set(["append", "complete"]);
const NOT_RECORDS = /(?:headers|searchParams|notices)$/u;
/** A source without one of the names has no such write: it is not parsed. */
const ANY_NAME = new RegExp(String.raw`\b(?:${[...NAMED, ...COMMON].join("|")})\b`, "u");

/** What keeps a write from ending a tree that another worker moves. */
export type Fence =
  /** It names the lease of its holder, which the store compares in the write itself. */
  | "lease"
  /** It lands on a `queued` record only: every worker moves a root from `queued` first, by a compare-and-set, so none runs it. */
  | "queued only"
  /** It ends nothing: the record is `running` or `paused` after it, or a `written` past turn, which has no run. */
  | "no end"
  | undefined;

export interface StatusWrite {
  readonly text: string;
  readonly fence: Fence;
}

const flat = (node: ts.Node): string =>
  node
    .getText()
    .replaceAll(/\s+/gu, " ")
    .replaceAll(/ (?=\??\.\w)/gu, "")
    .replaceAll(/([([{]) | (?=[)\]}])/gu, "$1")
    .replaceAll(/,(?=[)\]}])/gu, "");

/** What a name stands for: its `const` in the blocks around the use, else the name itself. */
function meaningOf(node: ts.Expression): ts.Expression {
  if (!ts.isIdentifier(node)) return node;
  for (let at: ts.Node = node; !ts.isSourceFile(at); at = at.parent) {
    if (!ts.isBlock(at.parent)) continue;
    for (const statement of at.parent.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const { name, initializer } of statement.declarationList.declarations)
        if (name.getText() === node.text && initializer !== undefined) return initializer;
    }
  }
  return node;
}

const NO_END =
  /^(?:\{.*status: ExecutionRecordStatus\.Written,|runningOutcome\(|(?:await )?queuedTurnOf\(|\{\.\.\.\w+, status: ExecutionRecordStatus\.Paused\}$)/u;
const QUEUED = /^(?:ExecutionRecordStatus\.)?Queued$/u;

function fenceOf(method: string, args: readonly ts.Expression[]): Fence {
  if (method === "completeUnderLease" || method === "completeUnlessInterrupted")
    return args.length >= 4 ? "lease" : undefined;
  if (method === "completeIfStatus" && args[1] !== undefined && QUEUED.test(flat(args[1])))
    return "queued only";
  const outcome = args[{ completeIfStatus: 2, complete: 1 }[method] ?? 0];
  return outcome !== undefined && NO_END.test(flat(meaningOf(outcome))) ? "no end" : undefined;
}

/** The name of a member `node` takes from something, and from what: read only for a name that asks it. */
function memberOf(node: ts.Node): { readonly name: string; readonly of: () => string } | undefined {
  if (ts.isPropertyAccessExpression(node))
    return { name: node.name.text, of: () => flat(node.expression) };
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return { name: node.argumentExpression.text, of: () => flat(node.expression) };
  if (ts.isBindingElement(node))
    return { name: (node.propertyName ?? node.name).getText(), of: () => "" };
  return undefined;
}

export function statusWritesOf(source: string): readonly StatusWrite[] {
  if (!ANY_NAME.test(source)) return [];
  const found: StatusWrite[] = [];
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    const member = memberOf(node);
    if (member === undefined) return;
    const { parent } = node;
    const isCall = ts.isCallExpression(parent) && parent.expression === node;
    const isCommon = isCall && COMMON.has(member.name) && !NOT_RECORDS.test(member.of());
    if (!NAMED.has(member.name) && !isCommon) return;
    if (isCall) found.push({ text: flat(parent), fence: fenceOf(member.name, parent.arguments) });
    else found.push({ text: flat(node), fence: undefined });
  };
  visit(ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true));
  return found;
}
