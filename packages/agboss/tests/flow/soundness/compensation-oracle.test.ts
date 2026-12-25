import { describe, expect, it } from "vitest";
import {
  isCommittedApart,
  undoableActionsOf,
  type UndoableAction,
} from "../../../src/flow/analyse/compensation.js";
import { walkFlow } from "../../../src/flow/analyse/walk.js";
import { declarationOf } from "../../../src/flow/decorators/declaration.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { LIMITS, walkParts } from "../../../src/flow/analyse/compensation-parts.js";
import {
  CompensationFindingKind,
  walkCompensations,
  type CompensationFinding,
} from "../../../src/flow/analyse/compensation-walk.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import {
  compensationCase,
  type CompensationCase,
  FINISH,
  type OracleUndo,
} from "./compensation-graphs.js";
import { wrongEndOf } from "./compensation-model.js";
import { skippableTrip } from "../fixtures/skippable-trip.js";
import { asFixture } from "../../helpers/as-fixture.js";

/**
 * #1756 AC7: the compensation walk against a model that keeps one entry for each visit, as the runtime does, on generated
 * graphs with loops, joins, copies, items, committers and shared undo actions: no accepted graph reaches a finish with an
 * entry that a side path owed or a committer had to commit, and none is refused for an action open once without such a finish.
 * And #1749: the walks over the parts of a graph find what the walk over all of it finds.
 *
 *   COMPENSATION_GRAPHS  how many graphs, from seed 0 on (default 500; the nightly run takes 20,000)
 *   COMPENSATION_SEED    replay: only the graph of this seed
 */
const GRAPHS = Number(process.env.COMPENSATION_GRAPHS ?? 500);
const ONLY = process.env.COMPENSATION_SEED;
const SEEDS =
  ONLY === undefined ? Array.from({ length: GRAPHS }, (_, seed) => seed) : [Number(ONLY)];

const undoablesOf = (undos: readonly OracleUndo[]): ReadonlyMap<ComponentName, UndoableAction> =>
  new Map(undos.map((undo) => [undo.action as ComponentName, asFixture<UndoableAction>(undo)]));

/** What `agboss check` says: the rule of the declaration (`[action.self-compensation]`), then the walk. */
const isAccepted = ({ graph, undos }: CompensationCase): boolean => {
  const undoables = undoablesOf(undos);
  if (![...undoables.values()].every(isCommittedApart)) return false;
  const { findings, isTooLarge } = walkCompensations(graph, undoables);
  return findings.length === 0 && !isTooLarge;
};

/** Refused for an action open once: that is exact, while "open several times" only says that nobody knows. */
const isSurelyRefused = ({ graph, undos }: CompensationCase): boolean =>
  walkCompensations(graph, undoablesOf(undos)).findings.some(
    (finding) => finding.kind !== CompensationFindingKind.OutOfOrder && !finding.isRepeated,
  );

/** What a finding claims, once for each action: a part names only the actions it watches. */
function claimsOf(finding: CompensationFinding): readonly string[] {
  switch (finding.kind) {
    case CompensationFindingKind.Uncompensated:
      return finding.missing.map(
        (action) =>
          `${finding.sidePath.label} owes ${action} at ${finding.finish}: ${String(finding.isRepeated)}`,
      );
    case CompensationFindingKind.Uncommitted:
      return [`${finding.action} open at ${finding.finish}: ${String(finding.isRepeated)}`];
    case CompensationFindingKind.OutOfOrder:
      return [`${finding.older} before ${finding.newer}`];
  }
}

const claimed = (findings: readonly CompensationFinding[]): readonly string[] =>
  [...new Set(findings.flatMap(claimsOf))].sort();

/** Whether the graph has an undoable action at all: an accepted graph without one proves nothing. */
const hasUndoable = ({ graph, undos }: CompensationCase): boolean =>
  undos.some(({ action }) => graph.edges.some(({ to }) => String(to) === action));

const isUndoneAndCommittedByOne = ({ undos }: CompensationCase): boolean =>
  undos.some(({ compensator, committer }) => compensator === committer);

const TIMEOUT = { timeout: 60_000 + SEEDS.length * 60 };

describe("#1756: generated graphs against a model with one entry for each visit", () => {
  it(
    `${String(SEEDS.length)} graphs: what the walk accepts ends with nothing owed`,
    TIMEOUT,
    () => {
      const cases = SEEDS.map((seed) => compensationCase(seed));
      const accepted = cases.filter(isAccepted);

      const wrong = accepted.flatMap((one) => {
        const end = wrongEndOf(one);
        const replay = `COMPENSATION_SEED=${String(one.seed)}`;
        return end === undefined
          ? []
          : [
              `${replay}: open at ${FINISH} on ${end}\n${JSON.stringify(one.undos)}\n${one.edges.join("\n")}`,
            ];
      });

      expect(wrong).toEqual([]);
      if (ONLY !== undefined) return;
      // a generator whose graphs are all right, or all refused, would prove nothing
      expect(accepted.length).toBeLessThanOrEqual(cases.length / 2);
      expect(accepted.filter(hasUndoable).length).toBeGreaterThanOrEqual(100);
      expect(cases.filter(isUndoneAndCommittedByOne).length).toBeGreaterThanOrEqual(10);
    },
  );

  it("a graph refused for an action open once has a path that leaves it open", TIMEOUT, () => {
    const refused = SEEDS.map((seed) => compensationCase(seed)).filter(isSurelyRefused);

    const wrongly = refused.filter((one) => wrongEndOf(one) === undefined);

    expect(wrongly.map(({ seed }) => seed)).toEqual([]);
    if (ONLY === undefined) expect(refused.length).toBeGreaterThanOrEqual(100);
  });

  it(
    "#1749: the walks over the parts find what the walk over the whole graph finds",
    TIMEOUT,
    () => {
      const walked = SEEDS.map((seed) => {
        const { graph, undos } = compensationCase(seed);
        const undoables = undoablesOf(undos);
        return {
          seed,
          whole: walkCompensations(graph, undoables),
          parts: walkParts(graph, undoables),
        };
      });
      // where the whole walk stopped there is nothing to compare with
      const comparable = walked.filter(({ whole }) => !whole.isTooLarge);

      const differing = comparable.filter(
        ({ whole, parts }) =>
          parts.isTooLarge ||
          claimed(whole.findings).join("\n") !== claimed(parts.findings).join("\n"),
      );

      expect(differing.map(({ seed }) => seed)).toEqual([]);
      if (ONLY === undefined) expect(comparable.length).toBeGreaterThan(SEEDS.length * 0.99);
    },
  );
});

describe("#1749: 40 bookings that a router runs or skips, each undone on the side path", () => {
  const [trip] = skippableTrip({ steps: 40, onError: "undoes-all" });

  it("are accepted", () => {
    expect(checkWorkflow(trip).errors).toEqual([]);
  });

  it("take fewer than 500,000 states, about a quarter of a second: counted, for a clock depends on the machine", () => {
    const declaration = declarationOf(trip);
    if (declaration?.kind !== ComponentKind.Workflow) throw new Error("the trip is a workflow");
    const { graph } = walkFlow(declaration.options.flow, trip);

    const check = walkParts(graph, undoableActionsOf(graph), { ...LIMITS, total: 500_000 });

    expect(check).toMatchObject({ findings: [], isTooLarge: false });
  });
});
