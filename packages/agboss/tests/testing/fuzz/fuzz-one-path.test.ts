import { describe, expect, it, vi } from "vitest";
import { ModelFileLimit } from "../../../src/files/model-files.js";
import { TestEnvironment } from "../../../src/testing/environment.js";
import { defined } from "../../../src/testing/defined.js";
import type { PathRunOutcome } from "../../../src/testing/fuzz/path-run.js";
import { FuzzShopApplication } from "./fixtures/fuzz-shop.application.js";

const mockRunPath =
  vi.fn<(setup: { orderFor?: (id: string) => unknown }) => Promise<PathRunOutcome>>();

vi.mock("../../../src/testing/fuzz/path-run.js", () => ({
  runPath: (setup: { orderFor?: (id: string) => unknown }) => mockRunPath(setup),
}));

const { fuzzOnePath } = await import("../../../src/testing/fuzz/fuzz-one-path.js");
const { UndoLedger } = await import("../../../src/testing/fuzz/undo-ledger.js");

const shopGraph = defined(
  (await TestEnvironment.of(FuzzShopApplication)).assembled.workflows[0],
).graph;
const baseSetup = {
  application: FuzzShopApplication,
  graph: shopGraph,
  dto: {},
  seed: 1,
  maxLoopVisits: 1,
  real: new Set<never>(),
};

describe("fuzzOnePath edge outcomes", () => {
  it("reports fuzz.refused-file-read when a refused file reached a reader model", async () => {
    mockRunPath.mockResolvedValueOnce({
      output: {
        status: "finished",
        path: [defined(shopGraph.starts[0])],
        finish: { name: "done" },
      } as never,
      readRefused: ["reader-agent"],
      ledger: new UndoLedger(() => [shopGraph]),
    });

    const result = await fuzzOnePath(baseSetup, 0, new Set(), {
      taken: { pathIndex: 0, covered: new Set(), agents: ["reader-agent"] },
      refused: ModelFileLimit.MediaType,
    });

    expect(result.violations).toEqual([
      {
        workflow: shopGraph.workflow,
        pathIndex: 0,
        seed: 1,
        code: "fuzz.refused-file-read",
        message: "the model of reader-agent was called with a file over the agent's media-type",
      },
    ]);
  });

  it("reports fuzz.unexpected-runtime-error when a refusal run rejects with a non-file error", async () => {
    mockRunPath.mockResolvedValueOnce({
      error: Object.assign(new Error("boom"), { code: "step.other" }),
      readRefused: [],
      ledger: new UndoLedger(() => [shopGraph]),
    });

    const result = await fuzzOnePath(baseSetup, 1, new Set(), {
      taken: { pathIndex: 0, covered: new Set(), agents: ["reader-agent"] },
      refused: ModelFileLimit.MaxFileSize,
    });

    expect(result.violations).toEqual([
      {
        workflow: shopGraph.workflow,
        pathIndex: 1,
        seed: 1,
        code: "fuzz.unexpected-runtime-error",
        message: "[step.other] boom",
      },
    ]);
    expect(result.path.refusedFile).toBe(ModelFileLimit.MaxFileSize);
  });

  it("omits a repeated start node when a failed path also drove its start", async () => {
    const startId = defined(shopGraph.starts[0]);
    const launchGraph = {
      ...shopGraph,
      analysis: {
        graph: {
          ...shopGraph.analysis.graph,
          edges: [
            ...shopGraph.analysis.graph.edges,
            {
              from: startId,
              to: "next-step",
              kind: "join-error",
              writes: [],
              launch: { form: "for-each-item", listed: [], branches: [], maxItems: 1 },
              error: class LimitItemsError extends Error {
                static code = "limit.items";
              },
            },
          ],
        },
      },
    } as never;
    mockRunPath.mockImplementationOnce(async (req?: { orderFor?: (id: string) => unknown }) => {
      req?.orderFor?.(startId);
      return Promise.resolve({
        error: Object.assign(new Error("fail"), { code: "step.action" }),
        readRefused: [],
        ledger: new UndoLedger(() => [launchGraph]),
      });
    });
    const result = await fuzzOnePath({ ...baseSetup, graph: launchGraph }, 0, new Set());
    expect(result.path.visitedNodes.filter((n) => n === startId)).toHaveLength(1);
  });
});
