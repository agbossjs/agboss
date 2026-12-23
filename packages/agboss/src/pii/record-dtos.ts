import type { DtoClass } from "../dto/types.js";

/**
 * The DTOs a workflow's kept records are masked by (review-014 B2): its paths' (`graph.dtos`) and the contract DTOs of
 * the A2A peers it reaches, which no node declares — an `@A2AAgent`'s `input` and `output` reach the history's
 * `a2aCalls` and a child's ended record all the same.
 */
const peers = new WeakMap<object, readonly DtoClass[]>();
const merged = new WeakMap<object, ReadonlyMap<string, DtoClass>>();

/** Remembers the A2A peers' contract DTOs of a workflow's runtime graph, at its assembly. */
export function rememberPeerDtos(graph: object, dtos: readonly DtoClass[]): void {
  peers.set(graph, dtos);
  merged.delete(graph);
}

/**
 * The DTOs a record of `graph`'s runs is masked by: its paths' and its peers' contracts' — one map per graph, so the
 * mask's class index is built once. A peer's DTO is keyed apart (`a2a:<name>`): a path's DTO of the same name stays.
 */
export function recordDtosOf(graph: {
  readonly dtos: ReadonlyMap<string, DtoClass>;
}): ReadonlyMap<string, DtoClass> {
  const known = merged.get(graph);
  if (known !== undefined) return known;
  const extra = peers.get(graph) ?? [];
  if (extra.length === 0) return graph.dtos;
  const all = new Map([...graph.dtos, ...extra.map((dto) => [`a2a:${dto.name}`, dto] as const)]);
  merged.set(graph, all);
  return all;
}
