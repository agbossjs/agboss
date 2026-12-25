import { hasSensitiveFields } from "../dto/redact.js";
import type { DtoClass } from "../dto/types.js";

/** An A2A peer a workflow reaches: its `@A2AAgent` name and its contract DTOs. */
export interface PeerContract {
  readonly agent: string;
  readonly input?: DtoClass | undefined;
  readonly output?: DtoClass | undefined;
}

/** What a kept A2A call holds in place of its data when no remembered contract names its agent. */
export const HIDDEN_CALL = "<hidden: no contract of this A2A agent>";

/** Whether an A2A agent's error may quote a `sensitive` field of its contract; so may one of an agent no contract names. */
export function mayQuoteContract(graph: object, agent: string): boolean {
  const contracts = peers.get(graph);
  if (contracts === undefined) return false;
  const own = contracts.filter((peer) => peer.agent === agent);
  if (own.length === 0) return true;
  return own.some(
    (peer) =>
      (peer.input !== undefined && hasSensitiveFields(peer.input)) ||
      (peer.output !== undefined && hasSensitiveFields(peer.output)),
  );
}

/** Which side of an A2A call a value is: what was sent, or what was read back. */
export type CallSide = "input" | "output";

/**
 * The DTOs a workflow's kept records are masked by: its paths' (`graph.dtos`) and the contract DTOs of
 * the A2A peers it reaches, which no node declares — an `@A2AAgent`'s `input` and `output` reach the history's
 * `a2aCalls` and a child's ended record all the same. The map is made once per graph, so the
 * mask's class index is built once.
 */
const peers = new WeakMap<object, readonly PeerContract[]>();
const merged = new WeakMap<object, ReadonlyMap<string, DtoClass>>();

/** Remembers the A2A peers of a workflow's runtime graph, at its assembly. */
export function rememberPeerDtos(graph: object, contracts: readonly PeerContract[]): void {
  peers.set(graph, contracts);
  merged.delete(graph);
}

interface Graph {
  readonly dtos: ReadonlyMap<string, DtoClass>;
}

/** The DTOs a record of `graph`'s runs is masked by: its paths' first, then every peer contract's — each class once, by identity. */
export function recordDtosOf(graph: Graph): ReadonlyMap<string, DtoClass> {
  const known = merged.get(graph);
  if (known !== undefined) return known;
  const contracts = peers.get(graph) ?? [];
  if (contracts.length === 0) return graph.dtos;
  // the paths' classes first: a path's value is masked as its own class, as before any peer was known
  const pathDtos = new Set(graph.dtos.values());
  const extra = [
    ...new Set(
      contracts.flatMap((peer) => [peer.input, peer.output].filter((dto) => dto !== undefined)),
    ),
  ].filter((dto) => !pathDtos.has(dto));
  const all = new Map([
    ...graph.dtos,
    ...extra.map((dto, at) => [`a2a:${String(at)}`, dto] as const),
  ]);
  merged.set(graph, all);
  return all;
}

/**
 * What the contracts of `agent` declare of one side of its calls; `undefined` for an agent no remembered contract names,
 * and nothing declared for a graph never assembled.
 */
export function contractDtosOf(
  graph: object,
  agent: string,
  side: CallSide,
): readonly DtoClass[] | undefined {
  const contracts = peers.get(graph);
  if (contracts === undefined) return [];
  const own = contracts.filter((peer) => peer.agent === agent);
  if (own.length === 0) return undefined;
  return own.flatMap((peer) => peer[side] ?? []);
}
