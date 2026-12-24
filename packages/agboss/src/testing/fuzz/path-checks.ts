import { CompensationStatus } from "../../flow/compensation.js";
import { EdgeKind, edgeKey, type FlowEdge } from "../../flow/analyse/flow-graph.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { ExploredFuzzPath, GraphFuzzViolation } from "./fuzz-types.js";
import type { SeenUndo, UndoLedger } from "./undo-ledger.js";
import { defined } from "../defined.js";

/**
 * What one fuzzed path proves (#1623): the compiled edges it took — read from the path the run
 * reports, an edge a driven node was told to take counted only once its target ran after it — and
 * its undo invariants: each wave of undos newest first (strictly decreasing `sequence`), every undo
 * `Compensated`, nothing left open by a run that ended without a finish.
 */

/** The kinds of node whose way out the fuzzer decides. */
export const DRIVEN: ReadonlySet<string> = new Set([
  ComponentKind.Agent,
  ComponentKind.Action,
  ComponentKind.Router,
]);

/** A copy's id (`critic-agent#2`) as its node's. */
const nodeOf = (id: string): string => id.replace(/#\d+/, "");

/** Whether `to` ran after `from` on `path`. */
function ranAfter(path: readonly string[], from: string, to: string): boolean {
  const at = path.indexOf(from);
  return at !== -1 && path.includes(to, at + 1);
}

/** The ways out of a node that something failed in: a path is told of one only by who made it fail. */
const FAILURES: ReadonlySet<EdgeKind> = new Set([EdgeKind.Error, EdgeKind.JoinError]);

/**
 * Whether `edge` can be read from the path alone: its target ran after it. A launch's always can. Of an undriven node (a
 * start, a child workflow) its error paths cannot, since the way through may reach the same step later; nor can any way out
 * of a start whose join was made to fail (`decided`).
 */
function isPassive(graph: RuntimeGraph, edge: FlowEdge, decided: ReadonlySet<string>): boolean {
  if (edge.kind === EdgeKind.Launch) return true;
  // an edge leaves a node of its graph
  const { kind } = defined(graph.nodes.get(edge.from)).declaration;
  return !DRIVEN.has(kind) && !FAILURES.has(edge.kind) && !decided.has(edge.from);
}

/** The edges a path took, `chosen` being the ones the director drove (`PathDirector.taken`). */
export function traversedEdgesOf(
  graph: RuntimeGraph,
  reported: readonly string[],
  chosen: readonly { readonly edge: FlowEdge }[],
): readonly string[] {
  const path = reported.map(nodeOf);
  const driven = chosen.map(({ edge }) => edge);
  const decided = new Set(driven.map((edge) => edge.from));
  const read = graph.analysis.graph.edges.filter((edge) => isPassive(graph, edge, decided));
  const taken = new Set(
    [...driven, ...read].filter((edge) => ranAfter(path, edge.from, edge.to)).map(edgeKey),
  );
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
  return undos.slice(1).flatMap((undo, at): GraphFuzzViolation[] => {
    const before = defined(undos[at]);
    if (before.reason !== undo.reason || undo.sequence < before.sequence) return [];
    const message = `undo out of LIFO order: ${undoText(before)} ran before ${undoText(undo)}`;
    return [{ ...place, code: "fuzz.compensation-order-violated", message }];
  });
}

/** The undo invariants of one run, whose run ended as `status` (`failed`: it rejected, so nothing it left open is committed). */
export function undoViolations(
  ledger: UndoLedger,
  status: ExploredFuzzPath["status"],
  place: PathPlace,
): readonly GraphFuzzViolation[] {
  const failed = ledger.undos
    .filter((undo) => undo.status !== CompensationStatus.Compensated)
    .map((undo): GraphFuzzViolation => ({
      ...place,
      code: "fuzz.dangling-compensation",
      message: `an undo failed: ${undoText(undo)}`,
    }));
  const dangling =
    status === "failed"
      ? ledger.dangling().map((open): GraphFuzzViolation => ({
          ...place,
          code: "fuzz.dangling-compensation",
          message: `${open.action} (sequence ${String(open.sequence)}) was left open: neither committed nor undone`,
        }))
      : [];
  return [...orderViolations(ledger.undos, place), ...failed, ...dangling];
}
