import { EdgeKind, type FlowGraph } from "../../../src/flow/analyse/flow-graph.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { itemAt } from "../fixtures/item-at.js";

/**
 * #1756: random flow graphs for the compensation oracle, one for each seed. A main path of undoable and read-only actions — some
 * launched beside each other, as copies or for the items of a list — ways back, and side paths that undo most of what is open.
 */

/** An undoable action, by name. */
export interface OracleUndo {
  readonly action: string;
  readonly compensator: string;
  readonly committer?: string;
}

export interface CompensationCase {
  readonly seed: number;
  readonly graph: FlowGraph;
  readonly undos: readonly OracleUndo[];
  /** The edges as a failure prints them. */
  readonly edges: readonly string[];
}

export const START = "s";
export const FINISH = "f";
const LAUNCHER = "l";

/** xorshift32 after a scramble of the seed: small, and the same on every platform. */
class Dice {
  private state: number;

  constructor(seed: number) {
    this.state = Math.imul(seed + 1, 0x9e3779b1) >>> 0 || 1;
    for (let round = 0; round < 8; round += 1) this.next();
  }

  /** From 0 up to 1. */
  private next(): number {
    let bits = this.state;
    bits ^= bits << 13;
    bits ^= bits >>> 17;
    bits ^= bits << 5;
    this.state = bits >>> 0;
    return this.state / 2 ** 32;
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  below(limit: number): number {
    return Math.floor(this.next() * limit);
  }

  one<T>(items: readonly T[]): T {
    return items[this.below(items.length)] as T;
  }

  shuffled<T>(items: readonly T[]): readonly T[] {
    return items
      .map((item) => ({ item, at: this.next() }))
      .sort((a, b) => a.at - b.at)
      .map(({ item }) => item);
  }
}

interface Launch {
  readonly launcher: string;
  readonly call: string;
  readonly listed: readonly string[];
  readonly branches: readonly { readonly node: string; readonly copies: number }[];
  readonly items?: object;
}

interface Edge {
  readonly from: string;
  readonly to: string;
  readonly kind: EdgeKind;
  readonly launch?: Launch;
  readonly join?: { readonly group?: { readonly targets: readonly string[] } };
  readonly error?: { readonly name: string };
}

/** The edges of a graph, each once: two paths may share a step. */
class Edges {
  private readonly byText = new Map<string, Edge>();

  add(edge: Edge): void {
    this.byText.set(JSON.stringify(edge), edge);
  }

  chain(nodes: readonly string[]): void {
    nodes.slice(1).forEach((to, index) => {
      this.add({ from: itemAt(nodes, index), to, kind: EdgeKind.Next });
    });
  }

  all(): readonly Edge[] {
    return [...this.byText.values()];
  }

  texts(): readonly string[] {
    return [...this.byText.keys()];
  }
}

function undosOf(dice: Dice): readonly OracleUndo[] {
  const actions = ["x", "y", "z"].slice(0, 1 + dice.below(3));
  const isShared = dice.chance(0.25);
  return actions.map((action) => {
    const compensator = isShared ? "u" : `u${action}`;
    if (!dice.chance(0.4)) return { action, compensator };
    // now and then the undo action itself, which the language refuses
    if (dice.chance(0.1)) return { action, compensator, committer: compensator };
    return { action, compensator, committer: dice.chance(0.3) ? "c" : `c${action}` };
  });
}

/** A launch of the undoable `nodes`: one for each item of a list, or branches with a copy or two. */
function launchOf(dice: Dice, nodes: readonly string[]): Launch {
  const isEach = nodes.length === 1 && dice.chance(0.4);
  return {
    launcher: LAUNCHER,
    call: isEach ? "forEachItem" : "inParallel",
    listed: nodes,
    branches: nodes.map((node) => ({ node, copies: !isEach && dice.chance(0.2) ? 2 : 1 })),
    ...(isEach ? { items: {} } : {}),
  };
}

interface Main {
  readonly nodes: readonly string[];
  readonly launch?: Launch;
}

/** The main path's steps in any order; some of the undoable ones may be launched at `l` instead. */
function mainOf(dice: Dice, undos: readonly OracleUndo[]): Main {
  const actions = undos.map(({ action }) => action);
  if (!dice.chance(0.4)) return { nodes: dice.shuffled([...actions, "m", "n"]) };
  const launched = actions.slice(0, 1 + dice.below(actions.length));
  const others = actions.filter((action) => !launched.includes(action));
  return {
    nodes: dice.shuffled([...others, "m", "n", LAUNCHER]),
    launch: launchOf(dice, launched),
  };
}

function addLaunch(dice: Dice, edges: Edges, launch: Launch, to: string): void {
  for (const node of launch.listed)
    edges.add({ from: LAUNCHER, to: node, kind: EdgeKind.Launch, launch });
  const isGroup = launch.listed.length > 1 && dice.chance(0.2);
  const join = isGroup ? { group: { targets: launch.listed.slice(0, 1) } } : {};
  edges.add({ from: LAUNCHER, to, kind: EdgeKind.Join, launch, join });
}

/** The main path: its steps, most of the committers, the finish. */
function addMain(
  dice: Dice,
  edges: Edges,
  { nodes, launch }: Main,
  undos: readonly OracleUndo[],
): void {
  const committers = new Set(undos.flatMap(({ committer }) => committer ?? []));
  const path = [START, ...nodes, ...[...committers].filter(() => dice.chance(0.9)), FINISH];
  path.slice(1).forEach((to, index) => {
    const from = itemAt(path, index);
    if (from === LAUNCHER && launch !== undefined) addLaunch(dice, edges, launch, to);
    else edges.add({ from, to, kind: EdgeKind.Next });
  });
}

/** What may be open when `nodes[index]` runs, oldest first. */
const openedBefore = (
  { nodes, launch }: Main,
  index: number,
  undos: readonly OracleUndo[],
): readonly OracleUndo[] =>
  nodes
    .slice(0, index)
    .flatMap((node) => (node === LAUNCHER ? (launch?.listed ?? []) : [node]))
    .flatMap((name) => undos.filter(({ action }) => action === name));

/** The side path of a failed `from`: the undo actions of what ran before it, newest first — sometimes one is forgotten. */
function addSidePath(
  dice: Dice,
  edges: Edges,
  main: Main,
  undos: readonly OracleUndo[],
  from: string,
): void {
  const undone = openedBefore(main, main.nodes.indexOf(from), undos)
    .toReversed()
    .map(({ compensator }) => compensator)
    .filter(() => dice.chance(0.7));
  const steps = [...undone, dice.chance(0.15) ? dice.one(main.nodes) : FINISH];
  const failed = { from, to: itemAt(steps, 0), error: { name: "Boom" } };
  if (from === LAUNCHER && main.launch !== undefined)
    edges.add({ ...failed, kind: EdgeKind.JoinError, launch: main.launch });
  else edges.add({ ...failed, kind: EdgeKind.Error });
  edges.chain(steps);
}

function graphOf(edges: readonly Edge[]): FlowGraph {
  const names = new Set(edges.flatMap(({ from, to }) => [from, to]));
  const kindOf = (name: string): ComponentKind =>
    name === FINISH ? ComponentKind.WorkflowFinish : ComponentKind.Action;
  return {
    nodes: new Map([...names].map((name) => [name, { name, kind: kindOf(name) }])),
    edges: edges.map((edge) => ({ writes: [], ...edge })),
    starts: [START],
  } as never;
}

/** The graph of `seed`. */
export function compensationCase(seed: number): CompensationCase {
  const dice = new Dice(seed);
  const undos = undosOf(dice);
  const main = mainOf(dice, undos);
  const edges = new Edges();
  addMain(dice, edges, main, undos);
  // a way back, or past some steps
  if (dice.chance(0.5)) {
    const from = dice.one(main.nodes.filter((node) => node !== LAUNCHER));
    edges.add({ from, to: dice.one(main.nodes), kind: EdgeKind.Next });
  }
  for (const from of dice.shuffled(main.nodes).slice(0, 1 + dice.below(3)))
    addSidePath(dice, edges, main, undos, from);
  return { seed, graph: graphOf(edges.all()), undos, edges: edges.texts() };
}
