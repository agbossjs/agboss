import { describe, expect, it } from "vitest";
import {
  isHoldoutFresh,
  verifyHoldoutChain,
  type HoldoutState,
} from "../../../src/eval/holdout/index.js";
import { holdoutReferenceOf } from "../../../src/eval/holdout/index.js";
import { lineOf, worldOf, type World } from "./support.js";

const NOW = new Date("2026-12-10T10:00:00.000Z");
const REF = holdoutReferenceOf("1".repeat(64));
const SUITE = "desk-eval-suite";
const DAY = 86_400_000;

/** A chain: a publication, then each run as [time, verdict] — an open and its close. */
function chainOf(
  world: World,
  runs: readonly (readonly [string, "pass" | "fail"])[],
): HoldoutState {
  const lines = [lineOf(world, [])];
  runs.forEach(([at, verdict], n) => {
    const id = `q${String(n)}`;
    lines.push(
      lineOf(world, lines, { queryId: id, timestamp: at }, { by: world.attester, kind: "query" }),
    );
    lines.push(
      lineOf(
        world,
        lines,
        { queryId: id, phase: "close", holdoutGap: 0, verdict, timestamp: at },
        { by: world.attester, kind: "query" },
      ),
    );
  });
  const state = verifyHoldoutChain(`${lines.join("\n")}\n`, world.registry, {
    mode: "ssh-key",
    now: NOW,
  });
  expect(state.ok).toBe(true);
  return state;
}

const fresh = (
  state: HoldoutState,
  over: { suite?: string; reference?: string } = {},
  maxAge = DAY,
) =>
  isHoldoutFresh(
    state,
    { suite: over.suite ?? SUITE, reference: over.reference ?? REF },
    maxAge,
    NOW,
  );

describe("#1468: the protected gate's freshness of the hidden run fails closed", () => {
  it("is fresh when the newest closed run passed within the age", () => {
    const state = chainOf(worldOf(), [["2026-12-10T09:00:00.000Z", "pass"]]);
    expect(fresh(state)).toBe(true);
    // at the very limit
    expect(fresh(state, {}, 3_600_000)).toBe(true);
  });

  it("is stale when the pass is older than the age", () => {
    const state = chainOf(worldOf(), [["2026-12-10T09:00:00.000Z", "pass"]]);
    expect(fresh(state, {}, 3_599_999)).toBe(false);
  });

  it("is stale when a newer fail follows an old pass", () => {
    const state = chainOf(worldOf(), [
      ["2026-12-09T10:00:00.000Z", "pass"],
      ["2026-12-10T09:59:00.000Z", "fail"],
    ]);
    expect(fresh(state, {}, 30 * DAY)).toBe(false);
  });

  it("is fresh again when a pass follows the fail", () => {
    const state = chainOf(worldOf(), [
      ["2026-12-09T10:00:00.000Z", "fail"],
      ["2026-12-10T09:59:00.000Z", "pass"],
    ]);
    expect(fresh(state)).toBe(true);
  });

  it("is stale for a reference the suite does not hold, a missing suite and a set with no run", () => {
    const state = chainOf(worldOf(), [["2026-12-10T09:00:00.000Z", "pass"]]);
    expect(fresh(state, { reference: holdoutReferenceOf("9".repeat(64)) })).toBe(false);
    expect(fresh(state, { suite: "other-eval-suite" })).toBe(false);
    expect(fresh(chainOf(worldOf(), []))).toBe(false);
  });

  it("is stale for an open run that was never closed", () => {
    const world = worldOf();
    const first = lineOf(world, []);
    const open = lineOf(
      world,
      [first],
      { timestamp: "2026-12-10T09:00:00.000Z" },
      { by: world.attester, kind: "query" },
    );
    const state = verifyHoldoutChain(`${first}\n${open}\n`, world.registry, {
      mode: "ssh-key",
      now: NOW,
    });
    expect(fresh(state)).toBe(false);
  });
});
