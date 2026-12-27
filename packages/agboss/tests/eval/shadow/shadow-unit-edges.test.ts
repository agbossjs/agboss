/**
 * #1477, #1586, #726 (shadow shard) — targeted unit tests for shadow boundary guards, A2A contextId
 * preservation in `shadowCallsOf`, and `suiteProvider` pinning in `replayRecord`.
 */
import { describe, expect, it, vi } from "vitest";
import { recordComponent } from "../../../src/components/metadata.js";
import { freezeBoundaries } from "../../../src/eval/shadow/shadow-boundaries.js";
import { shadowCallsOf } from "../../../src/eval/shadow/shadow-calls.js";
import { ShadowBoundary } from "../../../src/eval/shadow/shadow-kinds.js";
import { ShadowCassette } from "../../../src/eval/shadow/shadow-cassette.js";
import { inShadowScope } from "../../../src/eval/shadow/shadow-scope.js";
import { ShadowTripwire } from "../../../src/eval/shadow/shadow-tripwire.js";
import { A2ACallOperation, A2ACallStatus } from "../../../src/flow/runtime/a2a-calls.js";
import { historyRecordOf } from "../fixtures/history-records.js";

describe("shadow boundary guards and A2A contextId", () => {
  it("refuses rag.retrieve outside a search and leaves classes without retrieveArms unpatched", async () => {
    class PlainRag {
      retrieve(_query?: unknown) {
        return Promise.resolve([]);
      }
    }
    recordComponent(PlainRag, { kind: "rag", meta: { name: "plain-rag", topK: 2 } } as never);
    const instance = new PlainRag();
    freezeBoundaries(instance);

    const tripwire = new ShadowTripwire();
    const cassette = new ShadowCassette(
      [
        {
          boundary: ShadowBoundary.Rag,
          name: "plain-rag",
          input: "q",
          hasInput: true,
          answer: { kind: "returns", value: ["should-not-answer"] },
        },
      ],
      tripwire,
    );
    await expect(
      inShadowScope({ cassette, tripwire }, () => instance.retrieve("q")),
    ).rejects.toThrow();
    expect(tripwire.first).toEqual({ boundary: ShadowBoundary.Rag, name: "plain-rag" });
    expect("retrieveArms" in instance).toBe(false);
    expect(Reflect.get(instance, "retrieveArms")).toBeUndefined();
  });

  it("distinguishes options: undefined from options: null in ShadowCassette", () => {
    const cassette = new ShadowCassette(
      [
        {
          boundary: ShadowBoundary.Rag,
          name: "kb",
          input: "q",
          options: null,
          hasInput: true,
          answer: { kind: "returns", value: "null-opt" },
        },
        {
          boundary: ShadowBoundary.Rag,
          name: "kb",
          input: "q",
          hasInput: true,
          answer: { kind: "returns", value: "undef-opt" },
        },
      ],
      new ShadowTripwire(() => undefined),
    );

    expect(cassette.find(ShadowBoundary.Rag, "kb", "q", { options: undefined })).toEqual({
      kind: "returns",
      value: "undef-opt",
    });
    expect(cassette.find(ShadowBoundary.Rag, "kb", "q", { options: null })).toEqual({
      kind: "returns",
      value: "null-opt",
    });
  });

  it("keeps contextId options in shadowCallsOf only when contextId is present", () => {
    const base = {
      agent: "depot",
      operation: A2ACallOperation.Send,
      status: A2ACallStatus.Succeeded,
      input: { text: "hi" },
      output: { text: "ok" },
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:00:01.000Z",
    };
    const record = historyRecordOf("e-1", {
      actionCalls: [],
      a2aCalls: [{ ...base, contextId: "ctx-42" } as never, base as never],
    });

    const calls = shadowCallsOf(record).filter((c) => c.boundary === ShadowBoundary.A2A);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.options).toEqual({ contextId: "ctx-42" });
    expect("options" in (calls[1] ?? {})).toBe(false);
  });

  it("preserves a judge's own suiteProvider instead of overwriting with appProvider", async () => {
    vi.resetModules();
    const judgedReplay = vi.fn(() => Promise.resolve({ verdicts: [], usd: 0, tokens: 0 }));
    const candidateTurnOf = vi.fn(() => Promise.resolve(undefined));
    const requireApplication = vi.fn(() => ({ options: { modelProvider: "app-provider" } }));
    const criterionLoaderOf = vi.fn(() => () => ({}));
    vi.doMock("../../../src/eval/shadow/shadow-judges.js", () => ({
      judgedReplay,
      candidateTurnOf,
      keptTurnOf: () => undefined,
    }));
    vi.doMock("../../../src/application/application.js", () => ({ requireApplication }));
    vi.doMock("../../../src/eval/judge-gate/judge-world.js", () => ({ criterionLoaderOf }));
    vi.doMock("../../../src/eval/shadow/shadow-replay-world.js", () => ({
      preparedWorld: () => Promise.resolve(),
      transcriptsOf: () => ({}),
    }));
    vi.doMock("../../../src/eval/shadow/shadow-candidate-run.js", () => ({
      candidateRun: () =>
        Promise.resolve({ output: undefined, error: undefined, kept: { untaken: () => [] } }),
    }));
    vi.doMock("../../../src/eval/shadow/shadow-candidate.js", () => ({
      candidateRecordOf: () => Promise.resolve(undefined),
    }));
    vi.doMock("../../../src/eval/run/attempt-isolation.js", () => ({
      attemptChangeOf: () => ({ seams: {} }),
    }));

    class Stub {
      readonly id = 1;
    }
    const { replayRecord } = await import("../../../src/eval/shadow/shadow-run-one.js");
    const rec = historyRecordOf("e-1", { start: { name: "s", kind: "workflow-start" } as never });
    const app = { close: () => Promise.resolve() };
    const built = {
      app,
      assembled: { application: Stub },
      workflows: [{ deps: { config: { name: "wf" } } }],
      infrastructure: { clock: { now: () => new Date(0) } },
    };
    const base = { rebuild: () => Promise.resolve(built) };
    const judges = new Map([["s", [{ judge: Stub, suiteProvider: "suite-own" }, { judge: Stub }]]]);

    await replayRecord(
      {
        base: base as never,
        starts: new Map([["s", { component: Stub, workflow: "wf" }]]),
        idGenerator: { next: () => "id" } as never,
        judges: judges as never,
      },
      { record: rec, past: [] },
    );

    const pinned = (judgedReplay.mock.calls[0] as unknown[] | undefined)?.[1] as {
      suiteProvider?: string;
    }[];
    expect(pinned.map((p) => p.suiteProvider)).toEqual(["suite-own", "app-provider"]);
    vi.doUnmock("../../../src/eval/shadow/shadow-judges.js");
    vi.doUnmock("../../../src/application/application.js");
    vi.doUnmock("../../../src/eval/judge-gate/judge-world.js");
    vi.doUnmock("../../../src/eval/shadow/shadow-replay-world.js");
    vi.doUnmock("../../../src/eval/shadow/shadow-candidate-run.js");
    vi.doUnmock("../../../src/eval/shadow/shadow-candidate.js");
    vi.doUnmock("../../../src/eval/run/attempt-isolation.js");
  });
});
