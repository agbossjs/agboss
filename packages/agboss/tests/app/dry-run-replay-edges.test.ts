/**
 * #1620, #1621, #1708 (dry-run shard) — unit coverage for fork replay answers in `dryRunMcp`, `dryRunPeer`,
 * `dryRunStep`, shadow turn filtering in `thread-turns.ts`, and `sharedOf` in `dry-run-host.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { dryRunMcp, dryRunPeer } from "../../src/app/dry-run-answers.js";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../src/app/dry-run-scope.js";
import { dryRunStep } from "../../src/app/dry-run-step.js";
import { ALL_TURNS, lastSeen, seenOf } from "../../src/app/thread-turns.js";
import { Integer, Text } from "../../src/dto/index.js";
import { SimulationError } from "../../src/core/error-families/simulation-errors.js";
import { inShadowRun } from "../../src/experiments/shadow-run.js";
import { ToolRefusal } from "../../src/index.js";
import { usd } from "../../src/units/index.js";
import { inStep } from "../helpers/in-step.js";

class AskDto {
  @Text({ prompt: "q" })
  q!: string;
}
class ReplyDto {
  @Integer({ prompt: "n" })
  n!: number;
}

@A2AAgent({
  name: "replay-peer",
  url: "https://peer.example",
  costPerCall: usd(0.01),
  input: AskDto,
  output: ReplyDto,
})
class ReplayPeer extends A2AClient<AskDto, ReplyDto> {}

const replayScope = (answerTo: (call: unknown) => Promise<{ value: unknown } | undefined>) =>
  new DryRunScope({}, resolvedDryRun({}), undefined, () => new Date(0), { answerTo });

describe("dry-run replay answers in MCP, A2A, and steps", () => {
  it("dryRunMcp returns and records a replayed answer with boundary mcp", async () => {
    const answerTo = vi.fn(() => Promise.resolve({ value: { ok: true } }));
    const run = replayScope(answerTo);

    const out = await inDryRun(run, () => inStep(() => dryRunMcp("srv__tool", { a: 1 })));

    expect(out).toEqual({ value: { ok: true } });
    expect(answerTo).toHaveBeenCalledWith({ boundary: "mcp", name: "srv__tool", input: { a: 1 } });
    expect((await run.report()).effects).toMatchObject([
      {
        kind: "mcp",
        seamName: "srv__tool",
        resolution: "replayed-call",
        simulatedOutput: { ok: true },
      },
    ]);
  });

  it("dryRunPeer forwards contextId only when set and records replayed-call", async () => {
    const answerTo = vi.fn<(call: unknown) => Promise<{ value: unknown } | undefined>>(() =>
      Promise.resolve({ value: { n: 7 } }),
    );
    const run = replayScope(answerTo);

    const withCtx = await inDryRun(run, () =>
      inStep(() => dryRunPeer(new ReplayPeer(), ReplyDto, { q: "a" }, "ctx-1")),
    );
    const noCtx = await inDryRun(run, () =>
      inStep(() => dryRunPeer(new ReplayPeer(), ReplyDto, { q: "b" })),
    );

    expect(withCtx).toEqual({ value: { n: 7 } });
    expect(noCtx).toEqual({ value: { n: 7 } });
    expect(answerTo.mock.calls[0]?.[0]).toEqual({
      boundary: "a2a",
      name: "replay-peer.execute",
      input: { q: "a" },
      options: { contextId: "ctx-1" },
    });
    expect(answerTo.mock.calls[1]?.[0]).toEqual({
      boundary: "a2a",
      name: "replay-peer.execute",
      input: { q: "b" },
    });
    expect("options" in (answerTo.mock.calls[1]?.[0] as object)).toBe(false);
    expect((await run.report()).effects).toMatchObject([
      {
        kind: "a2a",
        seamName: "replay-peer",
        resolution: "replayed-call",
        simulatedOutput: { n: 7 },
      },
      {
        kind: "a2a",
        seamName: "replay-peer",
        resolution: "replayed-call",
        simulatedOutput: { n: 7 },
      },
    ]);
  });

  it("dryRunStep checks and records replayed write answers, skips recording for read-only, and skips checking refusals", async () => {
    class Step {
      readonly kind = "step";
    }
    const answerTo = vi.fn();
    const run = replayScope(answerTo);
    const step = (over: Record<string, unknown> = {}) => ({
      kind: "tool" as const,
      name: "pay",
      effect: "idempotent" as const,
      component: Step,
      ambient: false,
      input: { id: 1 },
      simulate: undefined,
      execute: vi.fn(() => "live"),
      check: vi.fn((v: unknown) => {
        if (typeof v !== "string") throw new Error("bad");
      }),
      synthesize: () => "synth",
      ...over,
    });

    answerTo.mockResolvedValueOnce({ value: "ok-write" });
    const writeStep = step();
    expect(await inDryRun(run, () => inStep(() => dryRunStep(writeStep)))).toBe("ok-write");
    expect(answerTo).toHaveBeenCalledWith({ boundary: "tool", name: "pay", input: { id: 1 } });
    expect(writeStep.check).toHaveBeenCalledWith("ok-write");
    expect(writeStep.execute).not.toHaveBeenCalled();

    answerTo.mockResolvedValueOnce({ value: "ok-read" });
    const readStep = step({ effect: "read-only" });
    expect(await inDryRun(run, () => inStep(() => dryRunStep(readStep)))).toBe("ok-read");
    expect(readStep.check).toHaveBeenCalledWith("ok-read");

    const refusal = ToolRefusal.of({ reason: "no" });
    answerTo.mockResolvedValueOnce({ value: refusal });
    const refusedStep = step();
    expect(await inDryRun(run, () => inStep(() => dryRunStep(refusedStep)))).toBe(refusal);
    expect(refusedStep.check).not.toHaveBeenCalled();

    answerTo.mockResolvedValueOnce({ value: 42 });
    const badStep = step();
    await expect(inDryRun(run, () => inStep(() => dryRunStep(badStep)))).rejects.toThrow(
      SimulationError.InvalidMock,
    );
    await expect(
      inDryRun(
        replayScope(() => Promise.resolve({ value: 42 })),
        () => inStep(() => dryRunStep(step())),
      ),
    ).rejects.toMatchObject({ target: "tools.pay" });

    expect((await run.report()).effects).toMatchObject([
      { kind: "tool", seamName: "pay", resolution: "replayed-call", simulatedOutput: "ok-write" },
    ]);
  });
});

describe("thread-turns seenOf and lastSeen", () => {
  const turn = (runId: string | undefined) =>
    ({ runId, createdAt: "2026-01-01T00:00:00.000Z" }) as never;

  it("outside a shadow run keeps turns even with undefined runId and reads only limit", async () => {
    const turns = [turn(undefined), turn("r1"), turn("r2")];
    expect(seenOf(turns)).toEqual(turns);

    const lastTurns = vi.fn(() => Promise.resolve(turns));
    const res = await lastSeen({ lastTurns }, "t1", "th1", 2);
    expect(lastTurns).toHaveBeenCalledWith("t1", "th1", 2);
    expect(res).toEqual([turn("r1"), turn("r2")]);
  });

  it("inside a shadow run reads ALL_TURNS, cuts at sourceExecutionId, and slices to limit", async () => {
    const turns = [turn("r1"), turn("r2"), turn("r3"), turn("src"), turn("r4")];
    const lastTurns = vi.fn(() => Promise.resolve(turns));
    const res = await inShadowRun(
      { experimentId: "e", variantId: "v", sourceExecutionId: "src" },
      () => lastSeen({ lastTurns }, "t1", "th1", 2),
    );
    expect(lastTurns).toHaveBeenCalledWith("t1", "th1", ALL_TURNS);
    expect(res).toEqual([turn("r2"), turn("r3")]);
  });
});

describe("dry-run-host sharedOf", () => {
  it("forwards seam/container fields, returns undefined dryRun without bounds, and enables routesDryRun with bounds", async () => {
    vi.resetModules();
    const applicationContainerOf = vi.fn();
    const oldLeasesLapsed = vi.fn(() => Promise.resolve());
    const sourcesOf = vi.fn(() => ({ fromSources: true }));
    vi.doMock("../../src/application/application-container.js", () => ({ applicationContainerOf }));
    vi.doMock("../../src/application/instance-sources.js", () => ({ oldLeasesLapsed, sourcesOf }));
    const { sharedOf } = await import("../../src/application/dry-run-host.js");

    const onCreate = vi.fn();
    const seams = {
      database: { id: "db" },
      reused: { id: "inst" },
      quiet: true,
      storeClock: { id: "sc" },
      businessClock: { id: "bc" },
      host: { bounds: { id: "hb" } },
    };
    const assembled = { outboundMasking: { id: "om" } };
    const options = { container: { existing: true } };

    const sharedWithoutBounds = { bounds: undefined };
    applicationContainerOf.mockReturnValueOnce(sharedWithoutBounds);
    const noBounds = await sharedOf(assembled as never, options as never, seams as never, {
      clock: {} as never,
      contexts: {} as never,
      processEnv: {},
      onCreate,
    });
    expect(noBounds.shared).toBe(sharedWithoutBounds);
    expect(noBounds).toHaveProperty("dryRun", undefined);
    expect(applicationContainerOf).toHaveBeenCalledWith(
      {
        fromSources: true,
        database: seams.database,
        instances: seams.reused,
        quiet: true,
        storeClock: seams.storeClock,
        businessClock: seams.businessClock,
        outboundMasking: assembled.outboundMasking,
        bounds: seams.host.bounds,
      },
      { existing: true, onCreate },
    );

    const bounds = { routesDryRun: false };
    applicationContainerOf.mockReturnValueOnce({ bounds });
    const withBounds = await sharedOf(assembled as never, options as never, seams as never, {
      clock: {} as never,
      contexts: {} as never,
      processEnv: {},
      onCreate,
    });
    expect(bounds.routesDryRun).toBe(true);
    expect(withBounds.dryRun?.owner).toBe(bounds);

    vi.doUnmock("../../src/application/application-container.js");
    vi.doUnmock("../../src/application/instance-sources.js");
  });
});
