import { CompensationStatus } from "../../flow/compensation.js";
import { EdgeKind, edgeKey, type FlowEdge } from "../../flow/analyse/flow-graph.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { GraphFuzzViolation } from "./fuzz-types.js";
import type { SeenUndo, UndoLedger } from "./undo-ledger.js";

/**
 * What one fuzzed path proves (#1623): the compiled edges it took — read from the path the run
 * reports, an edge a driven node was told to take counted only once its target ran after it — and
 * its undo invariants: each wave of undos newest first (strictly decreasing `sequence`), every undo
 * `Compensated`, nothing left open by a run that ended without a finish.
 */

/** The kinds of node whose way out the fuzzer decides. */
const DRIVEN: ReadonlySet<string> = new Set([
  ComponentKind.Agent,
  ComponentKind.Action,
  ComponentKind.Router,
]);

/** A copy's id (`critic-agent#2`) as its node's. */
const nodeOf = (id: string): string => id.replace(/#\d+$/, "");

/** Whether `to` ran after `from` on `path`. */
function ranAfter(path: readonly string[], from: string, to: string): boolean {
  const at = path.indexOf(from);
  return at >= 0 && path.indexOf(to, at + 1) > at;
}

/** Whether `edge` of an undriven node (a start, a child workflow) was taken: its target ran after it. */
function isPassive(graph: RuntimeGraph, edge: FlowEdge, path: readonly string[]): boolean {
  const kind = graph.nodes.get(edge.from)?.declaration.kind;
  if (kind === undefined || DRIVEN.has(kind)) return false;
  return (
    (edge.kind === EdgeKind.Next || edge.kind === EdgeKind.Case) &&
    ranAfter(path, edge.from, edge.to)
  );
}

/** The edges a path took. */
export function traversedEdgesOf(
  graph: RuntimeGraph,
  reported: readonly string[],
  chosen: readonly { readonly edge: FlowEdge }[],
): readonly string[] {
  const path = reported.map(nodeOf);
  const taken = new Set<string>();
  for (const { edge } of chosen) if (ranAfter(path, edge.from, edge.to)) taken.add(edgeKey(edge));
  for (const edge of graph.analysis.graph.edges) {
    const isLaunch = edge.kind === EdgeKind.Launch && ranAfter(path, edge.from, edge.to);
    if (isLaunch || isPassive(graph, edge, path)) taken.add(edgeKey(edge));
  }
  return [...taken].sort();
}

/** Where a violation was found. */
export interface PathPlace {
  readonly workflow: string;
  readonly pathIndex: number;
  readonly seed: number;
}

const undoText = (undo: SeenUndo): string =>
  `${undo.compensator} undoing ${undo.action} (sequence ${String(undo.sequence)}, ${undo.reason})`;

/** The waves of undos (consecutive undos of one reason) that did not run newest first. */
function orderViolations(undos: readonly SeenUndo[], place: PathPlace): GraphFuzzViolation[] {
  const out: GraphFuzzViolation[] = [];
  for (let at = 1; at < undos.length; at += 1) {
    const before = undos[at - 1];
    const undo = undos[at];
    if (before === undefined || undo === undefined) continue;
    if (before.reason !== undo.reason) continue;
    if (undo.sequence === 0 || before.sequence === 0 || undo.sequence < before.sequence) continue;
    out.push({
      ...place,
      code: "fuzz.compensation-order-violated",
      message: `undo out of LIFO order: ${undoText(before)} ran before ${undoText(undo)}`,
    });
  }
  return out;
}

/** The undo invariants of one run; `isUnfinished` — it ended without a finish. */
export function undoViolations(
  ledger: UndoLedger,
  isUnfinished: boolean,
  place: PathPlace,
): readonly GraphFuzzViolation[] {
  const failed = ledger.undos
    .filter((undo) => undo.status !== CompensationStatus.Compensated)
    .map((undo): GraphFuzzViolation => ({
      ...place,
      code: "fuzz.dangling-compensation",
      message: `an undo failed: ${undoText(undo)}`,
    }));
  const dangling = isUnfinished
    ? ledger.dangling().map((open): GraphFuzzViolation => ({
        ...place,
        code: "fuzz.dangling-compensation",
        message: `${open.action} (sequence ${String(open.sequence)}) was left open: neither committed nor undone`,
      }))
    : [];
  return [...orderViolations(ledger.undos, place), ...failed, ...dangling];
}
