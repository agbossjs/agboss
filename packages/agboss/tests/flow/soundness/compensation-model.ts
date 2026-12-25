import { EdgeKind, type FlowEdge } from "../../../src/flow/analyse/flow-graph.js";
import { type CompensationCase, FINISH, type OracleUndo, START } from "./compensation-graphs.js";

/**
 * #1756: what the runtime keeps of undoable actions, without the analyser's code: one entry for each visit that succeeded; a
 * visit of an undo action closes the newest entry it undoes, a committer closes every entry of its actions, and the branches
 * of a launch end in any order. An undo action named as the committer too closes no other entry here, although the runtime
 * writes "committed" on them: nobody undid those runs. A side path owes every entry open when it is entered.
 */

interface Entry {
  readonly action: string;
  readonly isOwed: boolean;
}

interface ModelState {
  readonly node: string;
  /** Oldest first. */
  readonly entries: readonly Entry[];
  readonly visits: Readonly<Record<string, number>>;
  readonly path: readonly string[];
}

/** A node is entered so many times at most, and so many states are followed: what lies behind is not looked at. */
const MAX_VISITS = 3;
const MAX_MODEL_STATES = 6_000;
/** How many items a list has. */
const ITEMS = [0, 1, 2, 3] as const;

function ordersOf(items: readonly string[]): readonly (readonly string[])[] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) =>
    ordersOf(items.toSpliced(index, 1)).map((rest) => [item, ...rest]),
  );
}

const repeated = (node: string, count: number): readonly string[] =>
  Array.from({ length: count }, () => node);

/** The branches a join edge takes the results of, in every order they may have ended. */
function endedBefore({ launch, join }: FlowEdge): readonly (readonly string[])[] {
  const branches = launch?.branches ?? [];
  if (launch?.items !== undefined)
    return ITEMS.map((count) => branches.flatMap(({ node }) => repeated(node, count)));
  const counted = branches
    .filter(({ node }) => join?.group === undefined || join.group.targets.includes(node))
    .flatMap(({ node, copies }) => repeated(node, copies));
  return ordersOf(counted);
}

class Model {
  constructor(private readonly undos: ReadonlyMap<string, OracleUndo>) {}

  /** The entries after a visit of `node`: an undo action closes the newest one it undoes. */
  undone(entries: readonly Entry[], node: string): readonly Entry[] {
    const newest = entries.findLastIndex(
      ({ action }) => this.undos.get(action)?.compensator === node,
    );
    return newest === -1 ? entries : entries.toSpliced(newest, 1);
  }

  isWrongEnd(entries: readonly Entry[]): boolean {
    return entries.some(
      ({ action, isOwed }) => isOwed || this.undos.get(action)?.committer !== undefined,
    );
  }

  private opened(entries: readonly Entry[], actions: readonly string[]): readonly Entry[] {
    const undoable = actions.filter((action) => this.undos.has(action));
    return [...entries, ...undoable.map((action) => ({ action, isOwed: false }))];
  }

  /** What may be open once `node` was left along `edge`. */
  left(entries: readonly Entry[], node: string, edge: FlowEdge): readonly (readonly Entry[])[] {
    const owed = (open: readonly Entry[]): readonly Entry[] =>
      open.map((entry) => ({ ...entry, isOwed: true }));
    if (edge.kind === EdgeKind.Error) return [owed(entries)];
    const succeeded = this.opened(entries, [node]).filter(({ action }) => {
      const undo = this.undos.get(action);
      return undo?.committer !== node || undo.compensator === node;
    });
    if (edge.kind === EdgeKind.JoinError) return [owed(succeeded)];
    if (edge.kind !== EdgeKind.Join) return [succeeded];
    return endedBefore(edge).map((ended) => this.opened(succeeded, ended));
  }
}

const keyOf = ({ node, entries, visits }: ModelState): string =>
  JSON.stringify([node, entries, Object.entries(visits).sort()]);

/** The states one step after `state`, whose entries are `entries` by now. */
function nextOf(
  { node, visits, path }: ModelState,
  entries: readonly Entry[],
  edges: readonly FlowEdge[],
  model: Model,
): readonly ModelState[] {
  return edges.flatMap((edge) => {
    const count = (visits[edge.to] ?? 0) + 1;
    if (edge.from !== node || edge.kind === EdgeKind.Launch || count > MAX_VISITS) return [];
    return model.left(entries, node, edge).map((after) => ({
      node: edge.to,
      entries: after,
      visits: { ...visits, [edge.to]: count },
      path: [...path, edge.to],
    }));
  });
}

/** A path to the finish with an entry open that was owed or not committed; `undefined` when none was found. */
export function wrongEndOf({ graph, undos }: CompensationCase): string | undefined {
  const model = new Model(new Map(undos.map((undo) => [undo.action, undo])));
  const seen = new Set<string>();
  const queue: ModelState[] = [{ node: START, entries: [], visits: { [START]: 1 }, path: [START] }];
  for (const state of queue) {
    const key = keyOf(state);
    if (seen.has(key)) continue;
    if (seen.size >= MAX_MODEL_STATES) return undefined;
    seen.add(key);
    const entries = model.undone(state.entries, state.node);
    if (state.node === FINISH && model.isWrongEnd(entries)) return state.path.join(" → ");
    queue.push(...nextOf(state, entries, graph.edges, model));
  }
  return undefined;
}
