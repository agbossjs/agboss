/**
 * unwind-launch shard — unit coverage for `join-held-site.ts`: missing launcher error message and
 * empty compensation fallback.
 */
import { describe, expect, it, vi } from "vitest";
import { heldSiteOf } from "../../../src/flow/runtime/launch/join-held-site.js";
import { stepFrameAt } from "../../../src/flow/runtime/step-frame.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { entryOf } from "./fixtures/compensation-entries.js";

vi.mock("../../../src/flow/runtime/step-frame.js", () => ({
  stepFrameAt: vi.fn(() => ({ tag: "frame" })),
}));

type HeldSiteArg = Parameters<typeof heldSiteOf>[0];

describe("heldSiteOf", () => {
  it("throws a TypeError naming the missing launcher node", () => {
    expect(() =>
      heldSiteOf(
        asFixture<HeldSiteArg>({
          state: { compensations: [], runId: "r1" },
          config: undefined,
          ticket: { launcher: "missing-node", visitNumber: 1 },
          deps: { graph: { nodes: new Map() } },
          joinUndo: {},
        }),
        new Error("join failed"),
      ),
    ).toThrow(new TypeError("missing-node is not a node of the graph"));
  });

  it("keeps state compensations unchanged when joinUndo has no compensations", () => {
    const existing = entryOf("existing");
    const node = { id: "launch-node" };
    const cause = new Error("join failed");

    const site = heldSiteOf(
      asFixture<HeldSiteArg>({
        state: { compensations: [existing], runId: "r1" },
        config: undefined,
        ticket: { launcher: "launch-node", visitNumber: 2 },
        deps: { graph: { nodes: new Map([["launch-node", node]]) } },
        joinUndo: {},
      }),
      cause,
    );

    expect(stepFrameAt).toHaveBeenCalledTimes(1);
    expect(site.state.compensations).toStrictEqual([existing]);
    expect(site.cause).toBe(cause);
  });
});
