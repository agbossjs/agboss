/**
 * #1614: a recovery lets go of a tree at its take, before this build is written on the execution, when the tree ended or when an answer
 * recorded since the look does not fit this build.
 */
import { describe, expect, it, vi } from "vitest";
import { recoveryTakeOf } from "../../src/app/recovery-take.js";

const STATE = { runId: "root-1", threadId: "t-1", tenantId: "acme", startedVersion: "1.0.0" };

function takeOf(status: string, answerFit?: { isLeft: () => Promise<boolean> }) {
  const deps = { turns: { byIds: () => Promise.resolve([{ status }]) } };
  return recoveryTakeOf({ deps, answerFit } as never, { ...STATE, turnId: "turn-1" }, STATE);
}

describe("the take of a recovery", () => {
  it.each([
    ["the tree still runs and its answers fit", "running", false, false],
    ["the tree ended", "answered", false, true],
    ["an answer does not fit this build", "running", true, true],
  ])("%s: over is %s, %s, %s", async (_, status, isLeft, isOver) => {
    const looks = vi.fn(() => Promise.resolve(isLeft));

    expect(await takeOf(status, { isLeft: looks }).isOver?.()).toBe(isOver);
    if (status === "running") expect(looks).toHaveBeenCalledExactlyOnceWith(STATE);
  });

  it("an application without the check takes a tree that runs", async () => {
    expect(await takeOf("running").isOver?.()).toBe(false);
  });
});
