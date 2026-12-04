import { describe, expect, it } from "vitest";
import { interpret } from "./interpreter.js";
import type { ActionSpec, Path, Program, Slot } from "./program.js";

/** #1456: what the constructs mean, pinned on small programs — the interpreter is the definition. */

const act = (id: string, writes: Slot, ...reads: [Slot, boolean?][]): ActionSpec => ({
  id,
  writes,
  reads: reads.map(([slot, optional]) => ({ slot, optional: optional ?? false })),
});
const done = (reads: Slot): Path["end"] => ({ t: "finish", finish: { id: "f", reads } });
const program = (path: Path): Program => ({ name: "p", path });
const NONE = { routes: {}, fails: [] };

describe("#1456 reference interpreter", () => {
  it("a write replaces the older value and outdates what was built from it", () => {
    const run = interpret(
      program({
        steps: [
          { t: "act", action: act("a1", "0", ["m"]) },
          { t: "act", action: act("a2", "1", ["0"]) },
          { t: "act", action: act("a3", "0", ["m"]) },
          { t: "act", action: act("a4", "2", ["1"]) },
        ],
        end: done("2"),
      }),
      NONE,
    );
    expect(run.faults).toEqual([{ at: "a4", fault: "outdated", slot: "1" }]);
  });

  it("a slot nothing wrote is missing, an empty optional one is fine", () => {
    const run = interpret(
      program({
        steps: [{ t: "act", action: act("a1", "0", ["3"], ["4", true]) }],
        end: done("0"),
      }),
      NONE,
    );
    expect(run.faults).toEqual([{ at: "a1", fault: "missing", slot: "3" }]);
    expect(run.visits.get("a1")).toEqual({ "3": false, "4": false });
  });

  it("a failed action writes nothing and its side path runs from the scope as it was", () => {
    const side: Path = { steps: [], end: { t: "finish", finish: { id: "g", reads: "m" } } };
    const flow = program({
      steps: [{ t: "act", action: act("a1", "0", ["m"]), onError: side }],
      end: done("0"),
    });
    expect(interpret(flow, { routes: {}, fails: ["a1"] }).outcome).toEqual({
      kind: "finished",
      finish: "g",
    });
    expect(interpret(flow, NONE).outcome).toEqual({ kind: "finished", finish: "f" });
    const unhandled = program({
      steps: [{ t: "act", action: act("a1", "0", ["m"]) }],
      end: done("0"),
    });
    expect(interpret(unhandled, { routes: {}, fails: ["a1"] }).outcome).toEqual({
      kind: "failed",
      at: "a1",
    });
  });

  it("a launch's branches read the scope of the launch, and its join writes all answers at once", () => {
    const run = interpret(
      program({
        steps: [
          { t: "act", action: act("a1", "0", ["m"]) },
          {
            t: "par",
            branches: [
              { action: act("a2", "1", ["0"]), skip: false },
              { action: act("a3", "2", ["0"]), skip: false },
            ],
          },
        ],
        end: done("1"),
      }),
      NONE,
    );
    expect(run.faults).toEqual([]);
    expect(run.scope.map((entry) => `${entry.slot}:${entry.producer}`)).toEqual([
      "0:a1",
      "1:a2",
      "2:a3",
      "m:start",
    ]);
  });

  it("a skipped branch that fails leaves its slot empty; another failure fails the launch, settled answers kept", () => {
    const side: Path = { steps: [], end: { t: "finish", finish: { id: "g", reads: "1" } } };
    const flow = program({
      steps: [
        {
          t: "par",
          branches: [
            { action: act("a1", "1", ["m"]), skip: false },
            { action: act("a2", "2", ["m"]), skip: true },
          ],
          onError: side,
        },
      ],
      end: done("1"),
    });
    const skipped = interpret(flow, { routes: {}, fails: ["a2"] });
    expect(skipped.scope.map((entry) => entry.slot)).toEqual(["1", "m"]);
    expect(skipped.outcome).toEqual({ kind: "finished", finish: "f" });
    const failed = interpret(flow, { routes: {}, fails: ["a1"] });
    expect(failed.outcome).toEqual({ kind: "finished", finish: "g" });
    // the side path reads slot 1, which a1 never gave: a fault, the witness of a join's missing answer
    expect(failed.faults).toEqual([{ at: "g", fault: "missing", slot: "1" }]);
  });

  it("a router continues on the route the script picks", () => {
    const flow = program({
      steps: [{ t: "act", action: act("a1", "0", ["m"]) }],
      end: {
        t: "route",
        router: { id: "r1" },
        routes: [
          { steps: [], end: { t: "finish", finish: { id: "f1", reads: "0" } } },
          { steps: [], end: { t: "finish", finish: { id: "f2", reads: "0" } } },
        ],
      },
    });
    expect(interpret(flow, { routes: { r1: 1 }, fails: [] }).outcome).toEqual({
      kind: "finished",
      finish: "f2",
    });
    expect(interpret(flow, NONE).path).toEqual(["start", "a1", "r1", "f1"]);
  });
});
