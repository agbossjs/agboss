/**
 * #1620 AC1 — a dry run reads live and writes nothing: every `Idempotency` call, every write the
 * guard sees and every ambient write is answered and listed, no live callback runs, and a real
 * execution afterwards with the same business key executes for real.
 */
import { afterEach, beforeEach, describe, expect } from "vitest";
import { ExecutionStatus } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { DryRunApplication, live, resetLive, starts } from "./fixtures/dry-run.workflow.js";

const test = testWith(DryRunApplication);
const order = { order: { orderId: "7" } };
const input = { orderId: "7" };

beforeEach(resetLive);
afterEach(resetLive);

describe("#1620 AC1 live reads, zero writes, a report", () => {
  test("AC1: runOnce — the read ran live, execute never ran, the entry names the key and the answer", async ({
    app,
  }) => {
    const result = await app.simulate(starts.runOnce as never, input as never);

    expect(result.status).toBe(ExecutionStatus.Finished);
    expect(live.lookups).toBe(1);
    expect(live.ledger).toBe(0);
    expect(result.simulation.effects).toEqual([
      expect.objectContaining({
        kind: "run-once",
        seamName: "book",
        declaredEffect: "writes-db",
        resolution: "idempotency-simulate",
        simulatedOutput: { receiptId: "simulated-7", amount: 1 },
      }),
    ]);
    expect(result.simulation.summary).toEqual({
      interceptedWrites: 1,
      synthesizedOutputs: 0,
      wouldPauseCount: 0,
    });
    expect(order).toBeDefined();
  });

  test("AC1: a real execution after the dry run books for real, under the same key", async ({
    app,
  }) => {
    await app.simulate(starts.runOnce as never, input as never);
    const real = await execute(app, starts.runOnce, input);

    expect(live.ledger).toBe(1);
    expect(real.output).toEqual({ receiptId: "live-7", amount: 1 });
  });

  test("AC1: sendOnce — the provider is never called, the request is masked in the report", async ({
    app,
  }) => {
    const result = await app.simulate(starts.sendOnce as never, input as never);

    expect(live.provider).toBe(0);
    const [entry] = result.simulation.effects;
    expect(entry).toMatchObject({
      kind: "send-once",
      target: "payments",
      operation: "charge",
      resolution: "schema-synthesized",
      partialStep: true,
    });
    expect(JSON.stringify(result.simulation)).not.toContain("jane.doe@example.com");
    expect(live.provider).toBe(0);
  });

  test("AC1: fenced — fn never runs", async ({ app }) => {
    const result = await app.simulate(starts.fenced as never, input as never);

    expect(live.fences).toBe(0);
    expect(result.simulation.effects).toEqual([
      expect.objectContaining({ kind: "fenced", seamName: "upsert", partialStep: true }),
    ]);
  });

  test("AC1: an at-least-once step's write on a service is never called; the step answers with its output", async ({
    app,
  }) => {
    const result = await app.simulate(starts.atLeastOnce as never, input as never);

    expect(live.mails).toBe(0);
    expect(live.lookups).toBe(1);
    expect(result.output).toMatchObject({ amount: expect.any(Number) as number });
    expect(result.simulation.effects).toEqual([
      expect.objectContaining({ declaredEffect: "writes-external", partialStep: true }),
    ]);
  });

  test("AC1: an @AllowAmbientEffects write step never enters execute()", async ({ app }) => {
    const result = await app.simulate(starts.ambient as never, input as never);

    expect(live.ambient).toBe(0);
    expect(result.simulation.effects).toEqual([
      expect.objectContaining({ kind: "action", resolution: "schema-synthesized" }),
    ]);
  });

  test("AC1: a read-only step runs live and is not listed", async ({ app }) => {
    const result = await app.simulate(starts.read as never, input as never);

    expect(live.lookups).toBe(1);
    expect(result.simulation.effects).toEqual([]);
  });

  test("AC1: execute(…, { dryRun: true }) is app.simulate", async ({ app }) => {
    const result = await app.execute(starts.runOnce as never, input as never, { dryRun: true });

    expect(result.simulation?.dryRun).toBe(true);
    expect(live.ledger).toBe(0);
  });
});
