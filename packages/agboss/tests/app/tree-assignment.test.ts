import { describe, expect, it } from "vitest";
import { ASSIGNMENT_KEY, assignmentOf, keptAssignment } from "../../src/app/tree-assignment.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const queueOf = (row?: object) =>
  ({ findByTenantIdAndExecutionId: () => Promise.resolve(row) }) as never;
const treesOf = () => new InMemoryExecutionTreeRepository(new InMemoryDatabase());

describe("#1665: a tree's assignment", () => {
  it("is what its row said when it began, and stays when the row changes or goes", async () => {
    const trees = treesOf();
    const kept = { experimentId: "e", variantId: "v", targetProfile: "p", targetBuildId: "b" };
    await keptAssignment(trees, TREE, { ...kept, workflow: "w" });
    await keptAssignment(trees, TREE, { targetProfile: "other" });

    expect(await assignmentOf(trees, queueOf(), TREE)).toEqual(kept);
    expect(await assignmentOf(trees, queueOf({ targetProfile: "other" }), TREE)).toEqual(kept);
  });

  it("is its row's until it is kept, and none for a tree of nothing", async () => {
    const trees = treesOf();
    await keptAssignment(trees, TREE, { targetProfile: undefined });
    expect(await trees.findByIdInTree(TREE, ASSIGNMENT_KEY)).toBeUndefined();
    expect(await assignmentOf(trees, queueOf({ workflow: "w" }), TREE)).toBeUndefined();
    expect(await assignmentOf(trees, queueOf({ targetBuildId: "b" }), TREE)).toEqual({
      targetBuildId: "b",
    });
  });
});
