/**
 * #1620 AC2 — an intercepted write is answered at the first seam that can: the caller's mock, the
 * component's `simulate()`, the `Idempotency` callback, a value of the output DTO; the same key in
 * one run is answered once; `onUnstubbedWrite: "fail"` refuses what nothing answers.
 */
import { beforeEach, describe, expect } from "vitest";
import { SimulationError } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import { DryRunApplication, live, resetLive, starts } from "./fixtures/dry-run.workflow.js";

const test = testWith(DryRunApplication);
const input = { orderId: "7" };

beforeEach(resetLive);

describe("#1620 AC2 resolution order", () => {
  test("AC2: a mock answers before the Idempotency simulate callback", async ({ app }) => {
    const result = await app.simulate(starts.runOnce as never, input as never, {
      mocks: { idempotency: { book: { receiptId: "mocked", amount: 9 } } },
    });

    expect(result.output).toEqual({ receiptId: "mocked", amount: 9 });
    expect(result.simulation.effects[0]).toMatchObject({ resolution: "mock" });
  });

  test("AC2: a mock is a function of the call's input", async ({ app }) => {
    const result = await app.simulate(starts.atLeastOnce as never, input as never, {
      mocks: {
        actions: {
          "at-least-once-action": (given: unknown) => ({
            receiptId: JSON.stringify(given),
            amount: 1,
          }),
        },
      },
    });

    expect(result.simulation.effects[0]).toMatchObject({ kind: "action", resolution: "mock" });
    expect(live.mails).toBe(0);
  });

  test("AC2: the component's simulate() runs live reads and answers", async ({ app }) => {
    const result = await app.simulate(starts.ownSimulate as never, input as never);

    expect(live.simulated).toBe(1);
    expect(live.lookups).toBe(1);
    expect(live.mails).toBe(0);
    expect(result.output).toEqual({ receiptId: "own-7", amount: 1 });
    expect(result.simulation.effects[0]).toMatchObject({ resolution: "component-simulate" });
  });

  test("AC2: a mock beats the component's simulate()", async ({ app }) => {
    const result = await app.simulate(starts.ownSimulate as never, input as never, {
      mocks: { actions: { "own-simulate-action": { receiptId: "mock", amount: 2 } } },
    });

    expect(live.simulated).toBe(0);
    expect(result.output).toEqual({ receiptId: "mock", amount: 2 });
  });

  test("AC2: a mock the output DTO refuses is SimulationError.InvalidMock", async ({ app }) => {
    await expect(
      app.simulate(starts.atLeastOnce as never, input as never, {
        mocks: { actions: { "at-least-once-action": { receiptId: 1 } } },
      }),
    ).rejects.toBeInstanceOf(SimulationError.InvalidMock);
  });

  test("AC2: a simulate() result the output DTO refuses is SimulationError.InvalidMock", async ({
    app,
  }) => {
    await expect(app.simulate(starts.badSimulate as never, input as never)).rejects.toBeInstanceOf(
      SimulationError.InvalidMock,
    );
  });

  test("AC2: one key twice in a run — the second is idempotency-replayed-in-run", async ({
    app,
  }) => {
    const result = await app.simulate(starts.twice as never, input as never);

    expect(result.simulation.effects.map((one: { resolution: string }) => one.resolution)).toEqual([
      "idempotency-simulate",
      "idempotency-replayed-in-run",
    ]);
    expect(live.ledger).toBe(0);
  });

  test("AC2: an unstubbed write is a schema-valid output by default", async ({ app }) => {
    const result = await app.simulate(starts.fenced as never, input as never);

    expect(result.output).toEqual({
      receiptId: expect.any(String) as string,
      amount: expect.any(Number) as number,
    });
    expect(result.simulation.summary.synthesizedOutputs).toBe(1);
  });

  test("AC2: onUnstubbedWrite fail — SimulationError.UnstubbedWrite names the seam, no value", async ({
    app,
  }) => {
    const failed = app.simulate(
      starts.fenced as never,
      input as never,
      { onUnstubbedWrite: "fail" } as never,
    );

    await expect(failed).rejects.toBeInstanceOf(SimulationError.UnstubbedWrite);
    await expect(failed).rejects.toMatchObject({ seamKind: "fenced", seamName: "upsert" });
    expect(live.fences).toBe(0);
  });

  test("AC2: onUnstubbedWrite fail also refuses an ambient write step", async ({ app }) => {
    await expect(
      app.simulate(starts.ambient as never, input as never, { onUnstubbedWrite: "fail" } as never),
    ).rejects.toBeInstanceOf(SimulationError.UnstubbedWrite);
    expect(live.ambient).toBe(0);
  });

  test("AC1: a project service that says nothing of its effect is never called in a dry run: SimulationError.Refused", async ({
    app,
  }) => {
    await expect(app.simulate(starts.undeclared as never, input as never)).rejects.toBeInstanceOf(
      SimulationError.Refused,
    );
    expect(live.plain).toBe(0);
  });

  test("AC1: the same service runs live in a real execution", async ({ app }) => {
    await app.execute(starts.undeclared as never, input as never);

    expect(live.plain).toBe(1);
  });

  test("AC1: a service reached through a token the step lists is refused in a dry run, makes no call, and works outside one", async ({
    app,
  }) => {
    await expect(app.simulate(starts.viaToken as never, input as never)).rejects.toMatchObject({
      seam: "service.undeclared",
    });
    expect(live.plain).toBe(0);

    await app.execute(starts.viaToken as never, input as never);

    expect(live.plain).toBe(1);
  });
});
