import type { DtoClass } from "../dto/types.js";

/** An A2A peer a workflow reaches (review-014 B2): its `@A2AAgent` name and its contract DTOs (`input`, `output`). */
export interface PeerContract {
  readonly agent: string;
  readonly dtos: readonly DtoClass[];
}

/**
 * The DTOs a workflow's kept records are masked by (review-014 B2): its paths' (`graph.dtos`) and the contract DTOs of
 * the A2A peers it reaches, which no node declares — an `@A2AAgent`'s `input` and `output` reach the history's
 * `a2aCalls` and a child's ended record all the same. Each map is made once per graph (and agent), so the mask's
 * class index is built once.
 */
const peers = new WeakMap<object, readonly PeerContract[]>();
const merged = new WeakMap<object, ReadonlyMap<string, DtoClass>>();
const byAgent = new WeakMap<object, Map<string, ReadonlyMap<string, DtoClass>>>();

/** Remembers the A2A peers of a workflow's runtime graph, at its assembly. */
export function rememberPeerDtos(graph: object, contracts: readonly PeerContract[]): void {
  peers.set(graph, contracts);
  merged.delete(graph);
  byAgent.delete(graph);
}

type Graph = { readonly dtos: ReadonlyMap<string, DtoClass> };

/**
 * `first`'s classes, then `rest`'s — each class once, by identity, never by name: two classes of one name are both
 * kept. A class of `first` is keyed `<prefix>:<n>`, a prefix no key of `rest` has, so none is replaced.
 */
function joined(prefix: string, first: readonly DtoClass[], rest: ReadonlyMap<string, DtoClass>) {
  const own = [...new Set(first)];
  const others = [...rest].filter(([, dto]) => !own.includes(dto));
  return new Map([...own.map((dto, at) => [`${prefix}:${at}`, dto] as const), ...others]);
}

/** The DTOs a record of `graph`'s runs is masked by: its paths' and every peer contract's. */
export function recordDtosOf(graph: Graph): ReadonlyMap<string, DtoClass> {
  const known = merged.get(graph);
  if (known !== undefined) return known;
  const contracts = peers.get(graph) ?? [];
  if (contracts.length === 0) return graph.dtos;
  // the paths' classes first: a path's value is masked as its own class, as before any peer was known
  const pathDtos = new Set(graph.dtos.values());
  const extra = [...new Set(contracts.flatMap((peer) => peer.dtos))].filter(
    (dto) => !pathDtos.has(dto),
  );
  const all = new Map([...graph.dtos, ...extra.map((dto, at) => [`a2a:${at}`, dto] as const)]);
  merged.set(graph, all);
  return all;
}

/**
 * The DTOs one A2A call of `agent` is masked by: that agent's own contract first — a value shaped like another peer's
 * DTO too is masked as the class it was sent or read as —, then every other one of `recordDtosOf`.
 */
export function callDtosOf(graph: Graph, agent: string): ReadonlyMap<string, DtoClass> {
  const cached = byAgent.get(graph) ?? new Map<string, ReadonlyMap<string, DtoClass>>();
  byAgent.set(graph, cached);
  const known = cached.get(agent);
  if (known !== undefined) return known;
  const own = (peers.get(graph) ?? []).filter((peer) => peer.agent === agent);
  const dtos = joined(
    "call",
    own.flatMap((peer) => peer.dtos),
    recordDtosOf(graph),
  );
  cached.set(agent, dtos);
  return dtos;
}
