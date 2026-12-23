import type { DtoClass } from "../dto/types.js";

/** An A2A peer a workflow reaches (review-014 B2): its `@A2AAgent` name and its contract DTOs. */
export interface PeerContract {
  readonly agent: string;
  readonly input?: DtoClass | undefined;
  readonly output?: DtoClass | undefined;
}

/** Which side of an A2A call a value is: what was sent, or what was read back. */
export type CallSide = "input" | "output";

/**
 * The DTOs a workflow's kept records are masked by (review-014 B2): its paths' (`graph.dtos`) and the contract DTOs of
 * the A2A peers it reaches, which no node declares — an `@A2AAgent`'s `input` and `output` reach the history's
 * `a2aCalls` and a child's ended record all the same. Each map is made once per graph (and agent and side), so the
 * mask's class index is built once.
 */
const peers = new WeakMap<object, readonly PeerContract[]>();
const merged = new WeakMap<object, ReadonlyMap<string, DtoClass>>();
const byCall = new WeakMap<object, Map<string, ReadonlyMap<string, DtoClass>>>();

/** Remembers the A2A peers of a workflow's runtime graph, at its assembly. */
export function rememberPeerDtos(graph: object, contracts: readonly PeerContract[]): void {
  peers.set(graph, contracts);
  merged.delete(graph);
  byCall.delete(graph);
}

interface Graph {
  readonly dtos: ReadonlyMap<string, DtoClass>;
}

/** A contract's DTOs, each side's own first: what one of its calls' values is masked by before any other class. */
const SIDES: Readonly<Record<CallSide, (peer: PeerContract) => readonly (DtoClass | undefined)[]>> =
  {
    input: (peer) => [peer.input, peer.output],
    output: (peer) => [peer.output, peer.input],
  };

const sidesOf = (peer: PeerContract, side: CallSide): readonly DtoClass[] =>
  SIDES[side](peer).filter((dto) => dto !== undefined);

/** The DTOs of `agent`'s own contracts for one side of a call, that side's first (#1763); none for an agent no contract names. */
export const ownDtosOf = (graph: Graph, agent: string, side: CallSide): readonly DtoClass[] => [
  ...new Set(
    (peers.get(graph) ?? [])
      .filter((peer) => peer.agent === agent)
      .flatMap((peer) => sidesOf(peer, side)),
  ),
];

/** The DTOs a record of `graph`'s runs is masked by: its paths' first, then every peer contract's — each class once, by identity. */
export function recordDtosOf(graph: Graph): ReadonlyMap<string, DtoClass> {
  const known = merged.get(graph);
  if (known !== undefined) return known;
  const contracts = peers.get(graph) ?? [];
  if (contracts.length === 0) return graph.dtos;
  // the paths' classes first: a path's value is masked as its own class, as before any peer was known
  const pathDtos = new Set(graph.dtos.values());
  const extra = [...new Set(contracts.flatMap((peer) => sidesOf(peer, "input")))].filter(
    (dto) => !pathDtos.has(dto),
  );
  const all = new Map([
    ...graph.dtos,
    ...extra.map((dto, at) => [`a2a:${String(at)}`, dto] as const),
  ]);
  merged.set(graph, all);
  return all;
}

/**
 * The DTOs one A2A call's `side` is masked by: its agent's DTO of that side first — a value shaped like another class
 * too is masked as the class it was sent or read as —, its other side's, then every other one of `recordDtosOf`, each
 * class once, by identity. `undefined` for an agent no remembered contract names (the caller hides its data whole);
 * a graph never assembled has no peers remembered and masks by its paths' DTOs.
 */
export function callDtosOf(
  graph: Graph,
  agent: string,
  side: CallSide,
): ReadonlyMap<string, DtoClass> | undefined {
  const contracts = peers.get(graph);
  if (contracts === undefined) return graph.dtos;
  const own = contracts.filter((peer) => peer.agent === agent);
  if (own.length === 0) return undefined;
  const cached = byCall.get(graph) ?? new Map<string, ReadonlyMap<string, DtoClass>>();
  byCall.set(graph, cached);
  const key = `${side}:${agent}`;
  const known = cached.get(key);
  if (known !== undefined) return known;
  const first = [...new Set(own.flatMap((peer) => sidesOf(peer, side)))];
  const rest = [...recordDtosOf(graph)].filter(([, dto]) => !first.includes(dto));
  const dtos = new Map([...first.map((dto, at) => [`call:${String(at)}`, dto] as const), ...rest]);
  cached.set(key, dtos);
  return dtos;
}
