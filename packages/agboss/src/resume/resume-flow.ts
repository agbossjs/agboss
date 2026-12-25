import { byName } from "../core/order.js";
import {
  SeenStatus,
  type ResumeEdge,
  type ResumeScope,
  type ResumeWrite,
  type WorkflowResumeContract,
} from "./resume-snapshot.js";

/**
 * The path-scope analysis started in mid-path (#1465, ADR-0043): the analyser's data-flow over the NEW build's graph,
 * seeded at the node an execution rests at with the scopes the OLD build held there. A node it reaches that reads a
 * value no scope of the walk holds names a resume the new build cannot continue. It runs on the snapshot's plain
 * data, so the same relation serves the CLI (two files), the running build (its own store) and a test.
 *
 * What it does not do: the outdating cascade of #271 (a value built from a slot that a later write renews). The new
 * build's own assembly proves its paths from a start; this walk only adds what the old checkpoint holds.
 */

/** More distinct scopes at one node than this stop the walk: the answer is "cannot tell", never a guess. */
export const MAX_WALK_SCOPES = 4096;

type Scope = ReadonlyMap<string, SeenStatus>;

/** The scope as a text, to tell two scopes apart. */
const keyOf = (scope: Scope): string =>
  JSON.stringify([...scope].sort(([left], [right]) => byName(left, right)));

const scopeOf = (seen: ResumeScope): Scope =>
  new Map(seen.map(({ slot, status }) => [slot, status]));

/** Every scope after the writes: one per combination of the optional values that are present. */
function written(scope: Scope, writes: readonly ResumeWrite[]): readonly Scope[] {
  return writes.reduce<readonly Scope[]>(
    (scopes, write) =>
      scopes.flatMap((before) => {
        const present = new Map(before).set(write.slot, SeenStatus.Current);
        return write.isOptional ? [before, present] : [present];
      }),
    [scope],
  );
}

/** The settled answers of a failed launch: each is one optional value, a list the finished items' list. */
function settled(scope: Scope, edge: ResumeEdge): Scope {
  const next = new Map(scope);
  for (const { slot, isSeveral } of edge.settled ?? []) {
    if (isSeveral) next.set(slot, SeenStatus.Current);
    else if (next.get(slot) !== SeenStatus.Current) next.set(slot, SeenStatus.Maybe);
  }
  return next;
}

/** The scopes an edge leads to from one scope. */
export function acrossEdge(scope: Scope, edge: ResumeEdge): readonly Scope[] {
  const own = written(scope, edge.writes);
  const joined = own.flatMap((after) => written(after, edge.joinWrites ?? []));
  return joined.map((after) => settled(after, edge));
}

/** What a walk found: the scopes at each node it reached, or that it was too large to finish. */
export interface Walk {
  readonly scopes: ReadonlyMap<string, readonly Scope[]>;
  readonly isTooLarge: boolean;
}

/**
 * The scopes at every node reachable from `at` in `next`'s graph, when the execution enters `at` holding any of
 * `seeds` (the scopes the old build held at its entry).
 */
export function walkFrom(
  next: WorkflowResumeContract,
  at: string,
  seeds: readonly ResumeScope[],
): Walk {
  const outgoing = new Map<string, ResumeEdge[]>();
  for (const edge of next.edges)
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
  const found = new Map<string, Map<string, Scope>>();
  // Stryker disable next-line ArrayDeclaration: a junk first item has no node, so it reads no edge and queues nothing
  const queue: { readonly node: string; readonly scope: Scope }[] = [];
  let isTooLarge = false;
  const add = (node: string, scope: Scope): void => {
    const known = found.get(node) ?? new Map<string, Scope>();
    found.set(node, known);
    const key = keyOf(scope);
    if (known.has(key)) return;
    if (known.size >= MAX_WALK_SCOPES) {
      isTooLarge = true;
      return;
    }
    known.set(key, scope);
    queue.push({ node, scope });
  };
  for (const seed of seeds.length === 0 ? [[]] : seeds) add(at, scopeOf(seed));
  for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
    for (const edge of outgoing.get(item.node) ?? [])
      for (const scope of acrossEdge(item.scope, edge)) add(edge.to, scope);
  }
  return {
    scopes: new Map([...found].map(([node, scopes]) => [node, [...scopes.values()]])),
    isTooLarge,
  };
}

/** The nodes reachable from `from` over the edges `follows` accepts, itself included. */
export function reach(
  edges: readonly ResumeEdge[],
  from: readonly string[],
  follows: (edge: ResumeEdge) => boolean = () => true,
): ReadonlySet<string> {
  const seen = new Set<string>(from);
  const queue = [...from];
  for (let node = queue.shift(); node !== undefined; node = queue.shift()) {
    for (const edge of edges) {
      if (edge.from !== node || seen.has(edge.to) || !follows(edge)) continue;
      seen.add(edge.to);
      queue.push(edge.to);
    }
  }
  return seen;
}
