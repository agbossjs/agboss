import { describe, expect, it } from "vitest";
import { LEFT_GRACE, LeftTrees } from "../../src/application/left-trees.js";
import type { LeftLook } from "../../src/app/left-tree.js";
import { seconds } from "../../src/units/index.js";

/** Looks at a tree at `at` ms; whether the look was told the wait is over. `"live"`: an instance that may move it is alive. */
function treesAt(): (at: number, found: LeftLook | "live", runId?: string) => Promise<boolean> {
  let now = 0;
  const trees = new LeftTrees({ now: () => new Date(now) });
  return async (at, found, runId = "run-1") => {
    now = at;
    const told: boolean[] = [];
    const record = { tenantId: "acme", runId, id: "turn" } as never;
    if (found === "live") {
      trees.forget(record);
      return false;
    }
    await trees.looked(record, (isDue) => {
      told.push(isDue);
      return Promise.resolve(found);
    });
    return told.includes(true);
  };
}

describe("#1665: the trees nobody here may move", () => {
  it("are due once they were free for the grace, each on its own", async () => {
    const looked = treesAt();
    expect(await looked(0, "free")).toBe(false);
    expect(await looked(LEFT_GRACE - 1, "free")).toBe(false);
    expect(await looked(LEFT_GRACE - 1, "free", "run-2")).toBe(false);
    expect(await looked(LEFT_GRACE, "held")).toBe(true);
    expect(await looked(LEFT_GRACE, "free", "run-2")).toBe(false);
  });

  it("begin their wait again when an instance that may move them was alive, however busy", async () => {
    const looked = treesAt();
    await looked(0, "free");
    await looked(seconds(30), "live");
    await looked(seconds(60), "free");
    expect(await looked(LEFT_GRACE, "free")).toBe(false);
    expect(await looked(LEFT_GRACE + seconds(60), "free")).toBe(true);
  });

  it("begin their wait again when an instance moves them, or when they were not seen for the grace", async () => {
    const looked = treesAt();
    await looked(0, "free");
    await looked(seconds(30), "busy");
    expect(await looked(LEFT_GRACE, "free")).toBe(false);
    expect(await looked(LEFT_GRACE * 2 - 1, "free")).toBe(false);
    expect(await looked(LEFT_GRACE * 3, "free")).toBe(false);
  });
});
