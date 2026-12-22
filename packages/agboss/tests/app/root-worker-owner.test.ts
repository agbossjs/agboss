/**
 * #1614 AC3: a root a worker runs is moved as the owner its row names: the first pass and the passes the drain goes on with
 * take that owner.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import type { TreeMoves } from "../../src/app/tree-moves.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import {
  JobSearchApplication,
  resetSeen,
  Searcher,
  SearchStart,
  ShortlistDto,
} from "./fixtures/run-input.workflow.js";

const moved: { call: unknown }[] = [];

vi.mock("../../src/app/tree-moves.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/app/tree-moves.js")>();
  return {
    ...original,
    treeMovesOf: (parts: Parameters<typeof original.treeMovesOf>[0]): TreeMoves => {
      const moves = original.treeMovesOf(parts);
      const first = moves.first.bind(moves);
      moves.first = (state, call, pass, held) => {
        moved.push({ call });
        return first(state, call, pass, held);
      };
      return moves;
    },
  };
});

beforeEach(() => {
  resetSeen();
  moved.length = 0;
});

const test = testWith(JobSearchApplication, {
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }],
});

describe("#1614 AC3: the owner of a root a worker runs", () => {
  test("AC3: the first pass is moved as the owner of the row", async ({ apps, mockModel }) => {
    mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
    const [ingress, worker] = apps;
    if (ingress === undefined || worker === undefined) throw new Error("two instances");
    const root = await ingress.enqueue(SearchStart, { text: "find", limit: 3 } as never, {
      ownerId: "owner-1",
    });

    await worker.ready();

    await expect
      .poll(
        async () =>
          (
            await ingress
              .resolve(RootExecutionQueueRepository)
              .findByTenantIdAndExecutionId("default", root.executionId)
          )?.status,
        { timeout: 8000 },
      )
      .toBe("answered");
    expect(moved).toEqual([{ call: { ownerId: "owner-1" } }]);
  });
});
