import { describe, expect, it, vi } from "vitest";
import {
  ExecutionHistoryStatus,
  ExecutionStatus,
  ForkError,
  type ForkProvenance,
} from "@agboss/core";
import { usd } from "@agboss/core/units";
import type { CommandContext } from "../../src/cli/context.js";

const mockForkExecution = vi.fn();
const mockClose = vi.fn(() => Promise.resolve());
const mockOpenSurface = vi.fn((_ctx: unknown, _opts: unknown) =>
  Promise.resolve({ forkExecution: mockForkExecution, close: mockClose }),
);

vi.mock("../../src/operator/local-surface.js", () => ({
  openLocalOperatorSurface: (ctx: unknown, opts: unknown) => mockOpenSurface(ctx, opts),
}));

const { executionFork } = await import("../../src/executions/fork.js");

const PROVENANCE: ForkProvenance = {
  sourceExecutionId: "e1",
  sourceThreadId: "t1",
  sourceStatus: ExecutionHistoryStatus.Finished,
  sourceKind: "execution-history",
  forkedFromStep: { nodeId: "a", visitNumber: 1 },
  skippedUpstreamSteps: 0,
  rehydratedSlots: [],
  isVouched: true,
  isSurrogated: false,
  maskedFields: [],
  workflow: {
    source: { version: "1.0.0", configHash: "a" },
    current: { version: "1.0.0", configHash: "a" },
    isChanged: false,
    changedNodes: [],
  },
  hasThreadMemory: false,
  effects: [
    { id: "fx-a", kind: "action", effect: "at-least-once" },
    { id: "fx-b", kind: "tool", effect: "at-least-once" },
  ],
  hasRedactedFields: false,
  boundaryMode: "live",
  appliedOverrides: { prompts: [], models: [], mocks: [] },
  sourceEffects: [],
};

const spend = {
  totalUsd: usd(0),
  calls: 0,
  unknownCalls: 0,
  byCategory: { agents: 0, routing: 0, guardrails: 0, tools: 0, evaluation: 0 },
  trace: [],
};

const makeCtx = (values: Record<string, unknown>, json = false) => {
  const said: string[] = [];
  const warned: string[] = [];
  const ctx: CommandContext = {
    values,
    positionals: ["fork", "e1"],
    json,
    io: { cwd: process.cwd(), env: {}, stdout: () => undefined, stderr: () => undefined },
    say: (line: string) => {
      said.push(line);
    },
    warn: (line: string) => {
      warned.push(line);
    },
  } as never;
  return { ctx, said, warned };
};

describe("executionFork orchestration", () => {
  it("refuses --remote with --live-effects or --records before opening the local surface", async () => {
    mockOpenSurface.mockClear();
    const live = makeCtx({
      remote: "https://ctrl.example",
      "from-step": "a",
      "live-effects": true,
    });
    await expect(executionFork(live.ctx)).rejects.toMatchObject({
      code: "usage.option-conflict",
    });
    const both = makeCtx({
      remote: "https://ctrl.example",
      "from-step": "a",
      records: "x.jsonl",
    });
    await expect(executionFork(both.ctx)).rejects.toMatchObject({
      code: "usage.option-conflict",
    });
    expect(mockOpenSurface).not.toHaveBeenCalled();
  });

  it("sets registersBuild=false for dry-run and unacked live, omits records when absent, and always closes surface", async () => {
    mockOpenSurface.mockClear();
    mockClose.mockClear();
    mockForkExecution.mockReset();
    mockForkExecution.mockResolvedValueOnce({
      executionId: "e2",
      threadId: "t2",
      tenantId: "default",
      status: ExecutionStatus.Paused,
      spend,
      fork: PROVENANCE,
    });
    const dry = makeCtx({ "from-step": "a" });
    await executionFork(dry.ctx);
    expect(mockOpenSurface).toHaveBeenCalledWith(dry.ctx, { registersBuild: false });
    expect(mockForkExecution.mock.calls[0]?.[0]).not.toHaveProperty("records");
    expect(dry.said).not.toContain("it waits for an answer: agboss pauses list shows its pauses");
    expect(mockClose).toHaveBeenCalledTimes(1);

    mockOpenSurface.mockClear();
    mockClose.mockClear();
    mockForkExecution.mockReset();
    mockForkExecution
      .mockRejectedValueOnce(
        new ForkError.UnacknowledgedEffects({ effects: ["fx-a", "fx-b"], unknown: [] }),
      )
      .mockImplementationOnce(async (req: { onReady: (f: ForkProvenance) => void }) => {
        req.onReady(PROVENANCE);
        return Promise.reject(new Error("unreachable"));
      });
    const unacked = makeCtx({ "from-step": "a", "live-effects": true });
    let thrown: unknown;
    try {
      await executionFork(unacked.ctx);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      code: "fork.unacknowledged-effects",
      advice: {
        hint: expect.stringContaining("--ack-effects fx-a,fx-b") as string,
      },
    });
    expect(mockOpenSurface).toHaveBeenCalledWith(unacked.ctx, { registersBuild: false });
    expect(mockClose).toHaveBeenCalledTimes(1);
  });

  it("sets registersBuild=true for acknowledged live fork and prints pause hint only when paused", async () => {
    mockOpenSurface.mockClear();
    mockClose.mockClear();
    mockForkExecution.mockReset();
    mockForkExecution.mockResolvedValueOnce({
      executionId: "e3",
      threadId: "t3",
      tenantId: "default",
      status: ExecutionStatus.Finished,
      output: { ok: true },
      spend,
      fork: PROVENANCE,
    });
    const live = makeCtx({ "from-step": "a", "live-effects": true, "ack-effects": ["fx-a,fx-b"] });
    await executionFork(live.ctx);
    expect(mockOpenSurface).toHaveBeenCalledWith(live.ctx, { registersBuild: true });
    expect(live.said).not.toContain("it waits for an answer: agboss pauses list shows its pauses");
    expect(mockClose).toHaveBeenCalledTimes(1);
  });
});
