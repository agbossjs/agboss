/**
 * #1620 AC1, AC2 — the scope of a dry run and what it reports: the options with their defaults, the
 * entry of each write (every fact, none invented), the masked report, the replay of one key, the
 * answers of the `Idempotency` seams and their refusals.
 */
import { describe, expect, it } from "vitest";
import {
  DryRunInterceptedSignal,
  DryRunScope,
  inDryRun,
  outsideDryRun,
  replayedAnswer,
  mockedValue,
  mockOf,
  resolvedDryRun,
  unstubbedWrite,
  currentDryRunScope,
  currentStep,
  definedOf,
  mockHintOf,
} from "../../src/app/dry-run-scope.js";
import { dryFenced, dryRunOnce, drySendOnce } from "../../src/app/dry-run-seams.js";
import { SimulationError } from "../../src/core/error-families/simulation-errors.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import type { IdempotencySendOptions } from "../../src/app/outbound-call-types.js";
import { asFixture } from "../helpers/as-fixture.js";
import { inStep } from "../helpers/in-step.js";

const NOW = new Date("2026-01-05T09:00:00.000Z");
const scope = (options: Parameters<typeof resolvedDryRun>[0] = {}, host?: object) =>
  new DryRunScope(
    {},
    resolvedDryRun(options),
    host === undefined ? undefined : asFixture<ConstructorParameters<typeof DryRunScope>[2]>(host),
    () => NOW,
  );

describe("#1620 the options of a dry run", () => {
  it("AC2: true and nothing are the defaults; an object keeps what it says", () => {
    const defaults = { onUnstubbedWrite: "synthesize", pausePolicy: "pause-ephemeral", mocks: {} };

    expect(resolvedDryRun(true)).toEqual(defaults);
    expect(resolvedDryRun(undefined)).toEqual(defaults);
    expect(resolvedDryRun({})).toEqual(defaults);
    expect(
      resolvedDryRun({
        onUnstubbedWrite: "fail",
        pausePolicy: "auto-approve",
        mocks: { tools: { a: 1 } },
      }),
    ).toEqual({
      onUnstubbedWrite: "fail",
      pausePolicy: "auto-approve",
      mocks: { tools: { a: 1 } },
    });
  });

  it("AC2: a mock is found by its own key only, a function mock is called with the input", async () => {
    const table = { a: 1, f: (given: unknown) => ({ got: given }) };

    expect(mockOf(table, "a")).toEqual({ mock: 1 });
    expect(mockOf(table, "toString")).toBeUndefined();
    expect(mockOf(undefined, "a")).toBeUndefined();
    expect(await mockedValue(1, "x")).toBe(1);
    expect(await mockedValue(table.f, "x")).toEqual({ got: "x" });
  });

  it("AC1: the scope in force is the one entered", () => {
    expect(currentDryRunScope()).toBeUndefined();
    const run = scope();

    expect(inDryRun(run, () => currentDryRunScope())).toBe(run);
    expect(inDryRun(run, () => outsideDryRun(() => currentDryRunScope()))).toBeUndefined();
    expect(inDryRun(run, () => outsideDryRun(() => "out"))).toBe("out");
  });

  it("AC1: replayedAnswer returns undefined outside a dry run and delegates to replay inside one", async () => {
    expect(await replayedAnswer({ boundary: "tool", name: "t", input: 1 })).toBeUndefined();
    const run = new DryRunScope({}, resolvedDryRun({}), undefined, () => NOW, {
      answerTo: (call) => Promise.resolve({ value: { got: call.name } }),
    });
    expect(
      await inDryRun(run, () => replayedAnswer({ boundary: "tool", name: "t", input: 1 })),
    ).toEqual({ value: { got: "t" } });
  });
});

describe("#1620 the report of a dry run", () => {
  it("AC1: an entry carries every fact it was given and no other; a payload goes through the mask", async () => {
    const run = scope();
    const mask = { value: (value: unknown) => Promise.resolve({ masked: value }) };

    await inStep(
      () =>
        run.record({
          kind: "send-once",
          component: "c",
          resolution: "mock",
          declaredEffect: "writes-external",
          seamName: "charge",
          target: "payments",
          operation: "op",
          businessKey: "order:7",
          input: { a: 1 },
          output: { b: 2 },
        }),
      { execution: { observability: mask } },
    );
    const [entry] = (await run.report()).effects;

    expect(entry).toEqual({
      kind: "send-once",
      step: expect.objectContaining({ nodeId: "agent" }),
      component: "c",
      resolution: "mock",
      declaredEffect: "writes-external",
      seamName: "charge",
      target: "payments",
      operation: "op",
      businessKey: { masked: "order:7" },
      input: { masked: { a: 1 } },
      simulatedOutput: { masked: { b: 2 } },
      recordedAt: NOW.toISOString(),
    });
  });

  it("AC1: an entry with only the required facts has no optional key, no output, no partialStep", async () => {
    const run = scope();

    await inStep(() => run.record({ kind: "tool", component: "c", resolution: "mock", input: 1 }));
    const [entry] = (await run.report()).effects;

    expect(Object.keys(entry ?? {}).sort()).toEqual([
      "component",
      "input",
      "kind",
      "recordedAt",
      "resolution",
      "step",
    ]);
    expect(entry?.input).toBe(1);
  });

  it("AC1: an output of undefined is an output when it is said to be one; a partial step says so", async () => {
    const run = scope();

    const said = await inStep(() =>
      run.record({
        kind: "action",
        component: "c",
        resolution: "mock",
        input: 1,
        output: undefined,
        hasOutput: true,
      }),
    );
    const own = await inStep(() =>
      run.record({ kind: "action", component: "c", resolution: "mock", input: 1, output: 0 }),
    );
    own.partialStep = true;
    const [first, second] = (await run.report()).effects;

    expect(said.hasOutput).toBe(true);
    expect(first).toHaveProperty("simulatedOutput", undefined);
    expect(second).toMatchObject({ simulatedOutput: 0, partialStep: true });
    expect(first).not.toHaveProperty("partialStep");
  });

  it("AC1: a record outside a step is a TypeError naming the rule", () => {
    expect(() =>
      scope().record({ kind: "tool", component: "c", resolution: "mock", input: 1 }),
    ).toThrow("a dry run records a write inside a step");
  });

  it("AC1: the summary counts every intercepted write, the synthesized ones and the pauses", async () => {
    const run = scope();
    await inStep(() => {
      run.record({ kind: "tool", component: "a", resolution: "mock", input: 1 });
      run.record({ kind: "tool", component: "b", resolution: "schema-synthesized", input: 1 });
      run.record({ kind: "tool", component: "c", resolution: "schema-synthesized", input: 1 });
      run.recordPause({
        step: asFixture<Parameters<DryRunScope["recordPause"]>[0]["step"]>({}),
        target: "t",
        autoApproved: false,
      });
      run.warn("w");
      run.warn("w");
      run.warn("v");
    });

    const report = await run.report();

    expect(report).toMatchObject({
      dryRun: true,
      warnings: ["w", "v"],
      summary: { interceptedWrites: 3, synthesizedOutputs: 2, wouldPauseCount: 1 },
    });
    expect(report.wouldPause).toEqual([{ step: {}, target: "t", autoApproved: false }]);
    expect(report.effects).toHaveLength(3);
  });

  it("AC1: the report is a copy: what was reported does not change when the run goes on", async () => {
    const run = scope();
    const first = await run.report();

    run.warn("late");
    run.recordPause({
      step: asFixture<Parameters<DryRunScope["recordPause"]>[0]["step"]>({}),
      target: "t",
      autoApproved: false,
    });

    expect(first.warnings).toEqual([]);
    expect(first.wouldPause).toEqual([]);
  });

  it("AC1: an overlay is made once per contract, from the host, and only when the host makes one", () => {
    const made: object[] = [];
    const asked: unknown[] = [];
    const host = {
      overlayOf: (contract: unknown) => {
        asked.push(contract);
        if (contract === Map) return undefined;
        const value = {};
        made.push(value);
        return value;
      },
    };
    const run = scope({}, host);

    expect(run.overlay(Set, {})).toBe(run.overlay(Set, {}));
    expect(made).toHaveLength(1);
    expect(run.overlay(Map, {})).toBeUndefined();
    expect(run.overlay(Map, {})).toBeUndefined();
    expect(asked).toEqual([Set, Map]);
    expect(scope().overlay(Set, {})).toBeUndefined();
  });
});

describe("#1620 the signal and the refusals", () => {
  it("AC2: the signal names the component, the kind and the seam; with no seam, no dangling text", () => {
    const signal = (seamName?: string) =>
      new DryRunInterceptedSignal(
        asFixture<ConstructorParameters<typeof DryRunInterceptedSignal>[0]>({
          component: "c",
          kind: "fenced",
          ...(seamName === undefined ? {} : { seamName }),
        }),
      );

    expect(signal("up").message).toBe(
      'dry run: c reached fenced up — nothing was written; answer it with mocks.idempotency["up"]',
    );
    expect(signal().message).toBe(
      'dry run: c reached fenced  — nothing was written; answer it with mocks.idempotency["c"]',
    );
    expect(signal().name).toBe("DryRunInterceptedSignal");
    expect(signal()).toBeInstanceOf(Error);
  });

  it("AC2: UnstubbedWrite names the component, the seam and the effect, never a value", () => {
    const error = unstubbedWrite({
      kind: "run-once",
      component: "c",
      resolution: "schema-synthesized",
      seamName: "book",
      declaredEffect: "writes-db",
      input: { secret: "x" },
    });

    expect(error).toBeInstanceOf(SimulationError.UnstubbedWrite);
    expect(error).toMatchObject({
      component: "c",
      seamKind: "run-once",
      seamName: "book",
      declaredEffect: "writes-db",
    });
    expect(error.message).toBe(
      'dry run: c reached a write (run-once "book", writes-db) with no mock and no simulate() — nothing was written; add mocks.idempotency["book"] to the dry run, or run with onUnstubbedWrite: "synthesize"',
    );
    expect(error.message).not.toContain("secret");
    expect(
      unstubbedWrite({ kind: "tool", component: "c", resolution: "schema-synthesized", input: 1 })
        .message,
    ).toBe(
      'dry run: c reached a write (tool, undeclared effect) with no mock and no simulate() — nothing was written; add mocks.tools["c"] to the dry run, or run with onUnstubbedWrite: "synthesize"',
    );
  });
});

describe("#1620 the Idempotency seams", () => {
  const entriesOf = async (run: DryRunScope) => (await run.report()).effects;

  it("AC2: runOnce is answered by its simulate, as a call that ran, and listed", async () => {
    const run = scope();

    const outcome = await inDryRun(run, () =>
      inStep(() => dryRunOnce<{ v: number }>("book", "order:7", () => ({ v: 1 }))),
    );

    expect(outcome).toEqual({ status: "ran", result: { v: 1 }, token: 0 });
    expect(await entriesOf(run)).toEqual([
      expect.objectContaining({
        kind: "run-once",
        seamName: "book",
        declaredEffect: "writes-db",
        businessKey: "order:7",
        component: "agent",
        resolution: "idempotency-simulate",
        simulatedOutput: { v: 1 },
      }),
    ]);
  });

  it("AC2: outside a dry run no seam answers", () => {
    expect(dryRunOnce("a", undefined, undefined)).toBeUndefined();
    expect(dryFenced("a", undefined)).toBeUndefined();
    expect(
      drySendOnce(
        asFixture<Parameters<typeof drySendOnce>[0]>({
          name: "a",
          target: "t",
          request: {},
          send: () => 1,
        }),
      ),
    ).toBeUndefined();
  });

  it("AC2: the same key twice is one answer, the second listed as replayed; another key, name or kind is its own", async () => {
    const run = scope();
    let calls = 0;
    const simulate = () => ({ n: (calls += 1) });

    await inDryRun(run, () =>
      inStep(async () => {
        const first = await dryRunOnce<{ n: number }>("book", "k", simulate);
        const again = await dryRunOnce<{ n: number }>("book", "k", simulate);
        const other = await dryRunOnce<{ n: number }>("book", "k2", simulate);
        const named = await dryRunOnce<{ n: number }>("book2", "k", simulate);
        const send = await drySendOnce<object, { n: number }>(
          asFixture<IdempotencySendOptions<object, { n: number }>>({
            name: "book",
            key: "k",
            target: "t",
            request: {},
            simulate,
          }),
        );
        expect([
          first?.result.n,
          again?.result.n,
          other?.result.n,
          named?.result.n,
          send?.result.n,
        ]).toEqual([1, 1, 2, 3, 4]);
      }),
    );

    expect((await entriesOf(run)).map((one) => one.resolution)).toEqual([
      "idempotency-simulate",
      "idempotency-replayed-in-run",
      "idempotency-simulate",
      "idempotency-simulate",
      "idempotency-simulate",
    ]);
    expect(calls).toBe(4);
  });

  it("AC2: with no business key the call is the step's: the same step twice replays, another step does not", async () => {
    const run = scope();
    const simulate = () => ({ v: 1 });

    await inDryRun(run, async () => {
      await inStep(() => dryRunOnce("a", undefined, simulate), { step: { idempotencyKey: "s1" } });
      await inStep(() => dryRunOnce("a", undefined, simulate), { step: { idempotencyKey: "s1" } });
      await inStep(() => dryRunOnce("a", undefined, simulate), { step: { idempotencyKey: "s2" } });
    });

    expect((await entriesOf(run)).map((one) => one.resolution)).toEqual([
      "idempotency-simulate",
      "idempotency-replayed-in-run",
      "idempotency-simulate",
    ]);
  });

  it("AC2: an answer is plain JSON, not the object the callback made", async () => {
    const run = scope();
    const made = { v: 1 };

    const outcome = await inDryRun(run, () =>
      inStep(() => dryRunOnce<{ v: number }>("a", "k", () => made)),
    );
    if (outcome !== undefined) outcome.result.v = 99;
    const replay = await inDryRun(run, () =>
      inStep(() => dryRunOnce<{ v: number }>("a", "k", () => made)),
    );

    expect(replay?.result).toEqual({ v: 1 });
    expect(made).toEqual({ v: 1 });
  });

  it("AC2: a mock beats the call's simulate; a function mock gets the call's input", async () => {
    const run = scope({ mocks: { idempotency: { charge: (given: unknown) => ({ got: given }) } } });

    const sent = await inDryRun(run, () =>
      inStep(() =>
        drySendOnce<{ id: number }, { got: unknown }>(
          asFixture<IdempotencySendOptions<{ id: number }, { got: unknown }>>({
            name: "charge",
            key: "k",
            target: "t",
            operation: "op",
            request: { id: 7 },
            simulate: () => ({ no: 1 }),
          }),
        ),
      ),
    );

    expect(sent).toEqual({
      status: "sent",
      result: { got: { id: 7 } },
      attempt: 1,
      idempotencyKey: "dry-run",
    });
    expect(await entriesOf(run)).toEqual([
      expect.objectContaining({
        kind: "send-once",
        resolution: "mock",
        target: "t",
        operation: "op",
        businessKey: "k",
        declaredEffect: "writes-external",
        input: { id: 7 },
      }),
    ]);
  });

  it("AC2: sendOnce names its operation, else the call's name; its simulate gets the request", async () => {
    const run = scope();

    await inDryRun(run, () =>
      inStep(async () => {
        await drySendOnce<{ id: number }, { echo: number }>(
          asFixture<IdempotencySendOptions<{ id: number }, { echo: number }>>({
            name: "n1",
            target: "t",
            request: { id: 3 },
            simulate: (given: { id: number }) => ({ echo: given.id }),
          }),
        );
      }),
    );

    expect(await entriesOf(run)).toEqual([
      expect.objectContaining({
        operation: "n1",
        simulatedOutput: { echo: 3 },
        resolution: "idempotency-simulate",
      }),
    ]);
  });

  it("AC2: the simulate callback runs read-only: a write in it is the guard's refusal", async () => {
    const run = scope();
    const { inComponent } = await import("../../src/app/effect-guard.js");
    const { guarded } = await import("../../src/app/effect-guard.js");
    class Writer {
      go(): string {
        return "w";
      }
    }
    const writer = guarded(new Writer(), Writer, { effect: "writes-db", label: undefined });

    await expect(
      inDryRun(run, () =>
        inStep(() => inComponent("s", "idempotent", () => dryRunOnce("a", "k", () => writer.go()))),
      ),
    ).rejects.toBeInstanceOf(IdempotencyError.UnprotectedWrite);
  });

  it("AC2: fenced is answered by its simulate; nothing answering unwinds the step, or fails under fail", async () => {
    const run = scope();

    expect(await inDryRun(run, () => inStep(() => dryFenced("f", () => "ok")))).toBe("ok");
    const unwound = await inDryRun(run, () => inStep(() => dryFenced("g", undefined))).catch(
      (error: unknown) => error,
    );
    expect(unwound).toBeInstanceOf(DryRunInterceptedSignal);
    expect((unwound as DryRunInterceptedSignal).entry).toMatchObject({
      kind: "fenced",
      seamName: "g",
      resolution: "schema-synthesized",
      declaredEffect: "writes-idempotent",
    });
    const failing = scope({ onUnstubbedWrite: "fail" });
    await expect(
      inDryRun(failing, () => inStep(() => dryFenced("g", undefined))),
    ).rejects.toBeInstanceOf(SimulationError.UnstubbedWrite);
    expect(await entriesOf(failing)).toEqual([]);
  });
});

describe("#1620 helpers of the scope", () => {
  it("AC1: definedOf drops what is undefined, keeps null, 0 and empty text", () => {
    expect(definedOf({ a: 1, b: undefined, c: null, d: 0, e: "" })).toEqual({
      a: 1,
      c: null,
      d: 0,
      e: "",
    });
    expect(Object.keys(definedOf({ a: undefined }))).toEqual([]);
  });

  it("AC1: currentStep is the step of the frame, and outside one a TypeError", async () => {
    expect(() => currentStep()).toThrow(new TypeError("a dry run records a write inside a step"));
    expect((await inStep(() => currentStep(), { step: { nodeId: "n-1" } })).nodeId).toBe("n-1");
  });

  it("AC2: runOnce and fenced of one name in one step are two calls, never one's answer for the other", async () => {
    const run = scope();

    await inDryRun(run, () =>
      inStep(async () => {
        await dryRunOnce("a", undefined, () => "once");
        expect(await dryFenced("a", () => "fenced")).toBe("fenced");
      }),
    );

    expect((await run.report()).effects.map((one) => one.resolution)).toEqual([
      "idempotency-simulate",
      "idempotency-simulate",
    ]);
  });

  it("AC2: a void answer is an answer: replayed with its (undefined) output present", async () => {
    const run = scope();

    await inDryRun(run, () =>
      inStep(async () => {
        expect(await dryFenced("v", () => undefined)).toBeUndefined();
      }),
    );
    const [first] = (await run.report()).effects;

    expect(first).toHaveProperty("simulatedOutput", undefined);
    const again = scope();
    await inDryRun(again, () =>
      inStep(async () => {
        await dryRunOnce("v", "k", () => undefined);
        await dryRunOnce("v", "k", () => undefined);
      }),
    );
    expect((await again.report()).effects[1]).toHaveProperty("simulatedOutput", undefined);
  });

  it("AC1: an entry's optional facts are present when given, and only then", async () => {
    const run = scope();

    await inDryRun(run, () =>
      inStep(async () => {
        await dryRunOnce("a", undefined, () => 1);
        await drySendOnce(
          asFixture<Parameters<typeof drySendOnce>[0]>({
            name: "b",
            key: "k",
            target: "t",
            operation: "o",
            request: {},
            simulate: () => 1,
          }),
        );
      }),
    );
    const [plain, full] = (await run.report()).effects;

    expect(plain).not.toHaveProperty("businessKey");
    expect(plain).not.toHaveProperty("target");
    expect(plain).not.toHaveProperty("operation");
    expect(full).toMatchObject({ businessKey: "k", target: "t", operation: "o" });
  });
});

describe("#1620 AC2 what a refusal or an unwind tells a caller to add", () => {
  it("AC2: the mock that answers each kind of write, by its key", () => {
    const hint = (kind: Parameters<typeof mockHintOf>[0]["kind"], seamName: string | undefined) =>
      mockHintOf({ kind, component: "step-1", seamName });

    expect([
      hint("tool", "refund"),
      hint("action", "book"),
      hint("run-once", "ledger"),
      hint("send-once", "charge"),
      hint("fenced", "upsert"),
      hint("mcp", "notes__put"),
      hint("a2a", "peer.execute"),
      hint("tool", undefined),
    ]).toEqual([
      'mocks.tools["step-1"] / mocks.actions["step-1"] (the step\'s), or a simulate() of the step',
      'mocks.tools["step-1"] / mocks.actions["step-1"] (the step\'s), or a simulate() of the step',
      'mocks.idempotency["ledger"]',
      'mocks.idempotency["charge"]',
      'mocks.idempotency["upsert"]',
      'mocks.mcp["notes__put"]',
      'mocks.a2a["peer.execute"]',
      'mocks.tools["step-1"]',
    ]);
    expect(mockHintOf({ kind: "tool", component: "refund", seamName: "refund" })).toBe(
      'mocks.tools["refund"]',
    );
    expect(mockHintOf({ kind: "action", component: "book", seamName: "book" })).toBe(
      'mocks.actions["book"]',
    );
  });

  it("AC2: a write that unwinds a step names the mock in the message", () => {
    const unwound = (kind: "mcp" | "a2a", seamName: string) =>
      new DryRunInterceptedSignal(
        asFixture<ConstructorParameters<typeof DryRunInterceptedSignal>[0]>({
          component: "c",
          kind,
          seamName,
        }),
      ).message;

    expect(unwound("mcp", "notes__put")).toContain('answer it with mocks.mcp["notes__put"]');
    expect(unwound("a2a", "peer")).toContain('answer it with mocks.a2a["peer"]');
  });
});
