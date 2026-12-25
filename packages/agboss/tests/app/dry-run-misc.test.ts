/**
 * #1620 AC1, AC3 — the small seams of a dry run: what a pause is answered with, the refusal of a seam, the family of its
 * errors, how `execute` and `simulate` make a dry run, and which stores the instance answers with an overlay.
 */
import { describe, expect, it, vi } from "vitest";
import { dryRunSent } from "../../src/app/dry-run-pause.js";
import { DRY_RUN_SEAMS, liveSeam, refuseSeam } from "../../src/app/dry-run-registry.js";
import {
  currentDryRunScope,
  DryRunScope,
  inDryRun,
  resolvedDryRun,
} from "../../src/app/dry-run-scope.js";
import { SimulationError } from "../../src/core/error-families/simulation-errors.js";
import { inShadowRun, outcomeOf } from "../../src/experiments/shadow-run.js";
import { dryRunCallsOf } from "../../src/application/dry-run-execute.js";
import { PauseKind } from "../../src/infrastructure/pause-record.js";
import type { DryRunHost } from "../../src/application/dry-run-host.js";
import type { Class } from "../../src/components/injection.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import { asFixture } from "../helpers/as-fixture.js";
import { inStep } from "../helpers/in-step.js";
import { testWith } from "../../src/testing/index.js";
import { ReadThroughRecordRepository } from "../../src/app/dry-run-stores.js";
import { ReadThroughFileRepository } from "../../src/app/dry-run-file-stores.js";
import { DryRunApplication, live, starts } from "./fixtures/dry-run.workflow.js";

const scope = (options: Parameters<typeof resolvedDryRun>[0] = {}) =>
  new DryRunScope({}, resolvedDryRun(options), undefined, () => new Date(0));
const pause = (kind: PauseKind, target = "refund-approval") =>
  asFixture<Parameters<typeof dryRunSent>[2]>({ target, kind });

describe("#1620 AC3 a pause in a dry run", () => {
  const sent = (
    run: DryRunScope,
    kind = PauseKind.Approval,
    channel?: { name: string },
    target?: string,
  ) => inDryRun(run, () => inStep(() => dryRunSent(run, channel, pause(kind, target))));

  it("AC3: the pause is listed with its target and its channel, and waits by default", async () => {
    const run = scope();

    expect(await sent(run, PauseKind.Approval, { name: "slack" })).toEqual({});
    expect((await run.report()).wouldPause).toEqual([
      {
        step: expect.objectContaining({ nodeId: "agent" }),
        target: "refund-approval",
        channel: "slack",
        autoApproved: false,
      },
    ]);
  });

  it("AC3: a pause with no channel names none", async () => {
    const run = scope();

    await sent(run);

    expect((await run.report()).wouldPause[0]).not.toHaveProperty("channel");
  });

  it("AC3: auto-approve approves a tool approval and says so; a question still waits and is not marked approved", async () => {
    const run = scope({ pausePolicy: "auto-approve" });

    expect(await sent(run)).toEqual({ decision: { approved: true } });
    expect(await sent(run, PauseKind.ExternalTask)).toEqual({});
    expect((await run.report()).wouldPause.map((one) => one.autoApproved)).toEqual([true, false]);
  });

  it("AC3: a scripted answer is taken by the target's own key, never by an inherited one, and is not 'auto-approved'", async () => {
    const run = scope({ pausePolicy: { answers: { "refund-approval": { approved: false } } } });

    expect(await sent(run)).toEqual({ decision: { approved: false } });
    expect(await sent(run, PauseKind.Approval, undefined, "other")).toEqual({});
    expect(await sent(run, PauseKind.Approval, undefined, "toString")).toEqual({});
    expect((await run.report()).wouldPause.map((one) => one.autoApproved)).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("AC3: outside a step nothing is listed", async () => {
    const run = scope();

    inDryRun(run, () => dryRunSent(run, undefined, pause(PauseKind.Approval)));

    expect((await run.report()).wouldPause).toEqual([]);
  });
});

describe("#1620 AC1 the refusal of a seam", () => {
  it("AC1: it names the seam and says nothing was called", () => {
    const error = (() => {
      try {
        refuseSeam("rag.write");
      } catch (thrown) {
        return thrown as SimulationError.Refused;
      }
      return undefined;
    })();

    expect(error).toBeInstanceOf(SimulationError.Refused);
    expect(error).toMatchObject({
      seam: "rag.write",
      code: "simulation.refused",
      kind: "refused",
      message:
        "dry run: rag.write is not answered by a dry run yet — the run is refused, nothing was called or written; nothing to add: a dry run never writes a knowledge base, index it in a live run",
    });
  });

  it("AC1: a live seam is no refusal even in a dry run; every other is, outside none", () => {
    expect(DRY_RUN_SEAMS.read).toBe("live");
    expect(() => {
      inDryRun(scope(), () => {
        liveSeam("read");
      });
    }).not.toThrow();
    expect(() => {
      inDryRun(scope(), () => {
        liveSeam("channel.poll");
      });
    }).toThrow(SimulationError.Refused);
    expect(() => {
      liveSeam("channel.poll");
    }).not.toThrow();

    const shadow = { experimentId: "e1", variantId: "v1" };
    expect(() => {
      inShadowRun(shadow, () => refuseSeam("rag.write"));
    }).toThrow(SimulationError.Refused);
    expect(outcomeOf(shadow)).toBe("refused");
  });

  it("AC1: the family names its variants by code and by kind", () => {
    const unstubbed = new SimulationError.UnstubbedWrite({
      component: "c",
      seamKind: "tool",
      seamName: undefined,
      declaredEffect: undefined,
    });
    const invalid = new SimulationError.InvalidMock({ target: "tools.a", issue: "bad" });

    expect(unstubbed).toMatchObject({
      code: "simulation.unstubbed-write",
      kind: "unstubbed-write",
    });
    expect(invalid).toMatchObject({ code: "simulation.invalid-mock", kind: "invalid-mock" });
    expect(unstubbed.message).toContain("a write reached a dry run with no mock and no simulate()");
    expect(invalid.message).toContain(
      "a mock or a simulate() result is not a valid output of its component",
    );
    expect(new SimulationError.Refused({ seam: "x" }).message).toContain(
      "a dry run reached an effect seam it cannot answer: it is refused, never run live",
    );
    expect(unstubbed).toBeInstanceOf(SimulationError);
    expect(unstubbed.name).toContain("SimulationError");
  });
});

describe("#1620 execute and simulate", () => {
  const fake = () => {
    const seen: { options: unknown; scope: DryRunScope | undefined }[] = [];
    const routed = () => ({
      execute: (_start: unknown, _input: unknown, ...options: unknown[]) => {
        seen.push({ options: options[0], scope: currentDryRunScope() });
        return Promise.resolve({ status: "finished" });
      },
    });
    const spy = vi.fn((call: () => Promise<unknown>) => call());
    const settled = <T>(call: () => Promise<T>): Promise<T> => spy(call) as Promise<T>;
    const host = asFixture<DryRunHost>({ owner: {}, overlays: { overlayOf: () => undefined } });
    const calls = dryRunCallsOf(
      { dryRun: host, clock: asFixture<Clock>({ now: () => new Date(0) }) },
      asFixture<Parameters<typeof dryRunCallsOf>[1]>(routed),
      settled,
    );
    return { seen, settled: spy, calls };
  };

  it("AC1: a call with no dryRun, or dryRun false, goes straight through, with its options as they were", async () => {
    const { seen, calls, settled } = fake();

    await calls.execute(asFixture<Class>({}), asFixture<never>({}));
    await calls.execute(
      asFixture<Class>({}),
      asFixture<never>({}),
      asFixture({ dryRun: false, threadId: "t" }),
    );

    expect(seen).toEqual([
      { options: undefined, scope: undefined },
      { options: { dryRun: false, threadId: "t" }, scope: undefined },
    ]);
    expect(settled).toHaveBeenCalledTimes(2);
  });

  it("AC1: a call with dryRun runs in a scope of its options, without dryRun in what the workflow gets", async () => {
    const { seen, calls } = fake();

    const result = await calls.execute(
      asFixture<Class>({}),
      asFixture<never>({}),
      asFixture({ dryRun: { onUnstubbedWrite: "fail" }, threadId: "t" }),
    );

    expect(seen[0]?.options).toEqual({ threadId: "t" });
    expect(seen[0]?.scope?.options.onUnstubbedWrite).toBe("fail");
    expect(result).toMatchObject({ status: "finished", simulation: { dryRun: true } });
  });

  it("AC1: simulate is a dry run whose options are the call's own beside the dry run's, each only when given", async () => {
    const { seen, calls, settled } = fake();

    await calls.simulate(asFixture<Class>({}), asFixture<never>({}));
    await calls.simulate(
      asFixture<Class>({}),
      asFixture<never>({}),
      asFixture({
        threadId: "t",
        onUnstubbedWrite: "fail",
        pausePolicy: "auto-approve",
        mocks: { tools: { a: 1 } },
      }),
    );

    expect(seen[0]?.scope?.options).toEqual(resolvedDryRun(true));
    expect(seen[1]?.options).toEqual({ threadId: "t" });
    expect(seen[1]?.scope?.options).toEqual({
      onUnstubbedWrite: "fail",
      pausePolicy: "auto-approve",
      mocks: { tools: { a: 1 } },
    });
    expect(settled).toHaveBeenCalledTimes(2);
  });

  it("AC1: an app with no dry-run host refuses a dry run, naming why", async () => {
    const calls = dryRunCallsOf(
      { clock: asFixture<Clock>({ now: () => new Date(0) }) },
      asFixture<Parameters<typeof dryRunCallsOf>[1]>(() => ({
        execute: () => Promise.resolve({}),
      })),
      (call) => call(),
    );

    await expect(calls.simulate(asFixture<Class>({}), asFixture<never>({}))).rejects.toThrow(
      "a dry run needs an application instance: this app was not built with one",
    );
  });
});

describe("#1620 AC1 which stores a dry run answers with an overlay", () => {
  const test = testWith(DryRunApplication);

  test("AC1: the cost ledger, the rate limits and the file transformers stay live; the rest are the run's own", async ({
    app,
  }) => {
    await app.simulate(starts.probe as never, { orderId: "7" } as never);
    const { probe } = live;

    for (const kept of ["ledger", "rateLimit", "transcriber", "redactor"])
      expect(probe[kept], kept).toBeUndefined();
    expect(probe.fenced).toBeDefined();
    expect(probe.fencedAgain).toBe(probe.fenced);
    expect(probe.fencedOverInline).toBeDefined();
    // one run's stores share one database
    expect(Reflect.get(probe.fenced as object, "database")).toBe(
      Reflect.get(probe.outbound as object, "database"),
    );
    expect(Reflect.get(probe.fenced as object, "database")).toBeDefined();
    expect(probe.records).toBeInstanceOf(ReadThroughRecordRepository);
    expect(probe.files).toBeInstanceOf(ReadThroughFileRepository);
  });

  test("AC1: the inline file store, which keeps no file, is no store to answer with an overlay", async ({
    app,
  }) => {
    live.probe.inline = true;

    await app.simulate(starts.probe as never, { orderId: "7" } as never);

    expect(live.probe.files).toBeUndefined();
    live.probe.inline = undefined;
  });
});
