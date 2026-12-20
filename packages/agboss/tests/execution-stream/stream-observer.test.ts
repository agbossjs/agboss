/** #1613: what the framework's own observer tells the execution stream of the events it hears. */
import { describe, expect, it } from "vitest";
import { ExecutionStreamObserver } from "../../src/app/stream-observer.js";
import { StreamRecording } from "../../src/app/stream-recording.js";
import { ResumeReason, SteerOutcome } from "../../src/core/observability.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import {
  HandOverReason,
  HandOverSite,
  LeaseTakeoverReason,
} from "../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, ms } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

/** An event the observer is told, as the hook takes it. */
const ev = (value: object): never => asFixture<never>(value);

const KEY = { tenantId: "t", rootExecutionId: "root-1" };

const base = (over: Record<string, unknown> = {}) => ({
  executionId: "root-1",
  parentExecutionId: undefined,
  rootExecutionId: "root-1",
  threadId: "th1",
  tenantId: "t",
  workflow: { name: "desk-workflow" },
  ...over,
});
const step = (key = "k1") =>
  ({
    component: { name: "desk-agent", kind: "agent" },
    nodeId: "desk-agent",
    visitNumber: 2,
    copyNumber: 1,
    idempotencyKey: key,
    validationAttempts: 0,
  }) as const;

function world(identityFails = false) {
  const database = new InMemoryDatabase();
  const store = new InMemoryExecutionStreamRepository(database);
  const clock = new VirtualClock();
  let asked = 0;
  const askedOf: unknown[] = [];
  const recording = new StreamRecording({
    streams: store,
    clock,
    retention: hours(1),
    maxEventsPerTree: 100,
    identityOf: (tree) => {
      asked += 1;
      askedOf.push(tree);
      return identityFails
        ? Promise.reject(new Error("down"))
        : Promise.resolve({ threadId: "th1", ownerId: "u1" });
    },
  });
  const observer = new ExecutionStreamObserver(recording);
  const read = async () => {
    // what a hook writes without waiting for it (a takeover) is in the store a few turns later
    for (let at = 0; at < 20; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    return (await store.readAfter(KEY, 0, 100))?.events ?? [];
  };
  return { observer, clock, read, asked: () => asked, askedOf, recording };
}

describe("the execution stream's observer (#1613)", () => {
  it("a start is the workflow's start with its thread, the envelope carries the ids, the time and no parent of a root", async () => {
    const { observer, read } = world();

    await observer.onExecutionStart(ev(base()));
    await observer.onExecutionStart(ev(base({ executionId: "c1", parentExecutionId: "root-1" })));

    const [root, child] = await read();
    expect(root).toEqual({
      sequence: 1,
      at: new Date("2026-01-05T09:00:00.000Z").toISOString(),
      tenantId: "t",
      rootExecutionId: "root-1",
      executionId: "root-1",
      workflow: "desk-workflow",
      event: { kind: "execution-started", start: "desk-workflow", threadId: "th1" },
    });
    expect(child).toMatchObject({ executionId: "c1", parentExecutionId: "root-1", sequence: 2 });
    expect(root).not.toHaveProperty("parentExecutionId");
  });

  it("a pause tells how many answers it waits for, that the framework holds it and why; a plain one neither", async () => {
    const { observer, read } = world();

    await observer.onExecutionPause(
      ev(base({ pending: [{}, {}], isHeld: true, holdReason: HoldReason.CheckpointUnreadable })),
    );
    await observer.onExecutionPause(ev(base({ pending: [{}] })));

    const events = (await read()).map((entry) => entry.event);
    expect(events).toStrictEqual([
      {
        kind: "execution-paused",
        isHeld: true,
        holdReason: HoldReason.CheckpointUnreadable,
        pendingCount: 2,
      },
      { kind: "execution-paused", pendingCount: 1 },
    ]);
  });

  it("a resume tells its reason", async () => {
    const { observer, read } = world();

    await observer.onExecutionResume(ev(base({ reason: ResumeReason.Recovered })));

    expect((await read())[0]?.event).toEqual({
      kind: "execution-resumed",
      reason: ResumeReason.Recovered,
    });
  });

  it.each([
    [
      "onExecutionEnd",
      { finish: { name: "desk-finish" } },
      { status: "finished", finish: "desk-finish" },
    ],
    ["onExecutionStop", {}, { status: "stopped" }],
    ["onExecutionCancel", {}, { status: "cancelled" }],
    [
      "onExecutionError",
      { error: { code: "limit.budget" } },
      { status: "failed", errorCode: "limit.budget" },
    ],
    ["onExecutionError", { error: new Error("no code") }, { status: "failed" }],
    ["onExecutionError", { error: { code: 5 } }, { status: "failed" }],
  ] as const)(
    "%s ends the stream with its status, and only what it knows of it",
    async (hook, extra, told) => {
      const { observer, read } = world();
      const hooks = {
        onExecutionEnd: (event: object) => observer.onExecutionEnd(ev(event)),
        onExecutionStop: (event: object) => observer.onExecutionStop(ev(event)),
        onExecutionCancel: (event: object) => observer.onExecutionCancel(ev(event)),
        onExecutionError: (event: object) => observer.onExecutionError(ev(event)),
      };

      await hooks[hook](base(extra));

      expect((await read())[0]?.event).toStrictEqual({ kind: "execution-ended", ...told });
    },
  );

  it("the root's end or pause lets its recorder go (the next event asks the identity again), a child's end does not", async () => {
    const { observer, asked } = world();

    await observer.onExecutionStart(ev(base()));
    await observer.onExecutionEnd(ev(base({ executionId: "c1", finish: { name: "f" } })));
    expect(asked()).toBe(1);
    await observer.onExecutionPause(ev(base({ pending: [] })));
    await observer.onExecutionResume(ev(base({ reason: ResumeReason.Answered })));
    expect(asked()).toBe(2);
    await observer.onExecutionEnd(ev(base({ finish: { name: "f" } })));
    await observer.onExecutionResume(ev(base({ reason: ResumeReason.Answered })));
    expect(asked()).toBe(3);
  });

  it("a step is told when it starts and when it ends, with how long it took and, of a router, where it went", async () => {
    const { observer, clock, read } = world();

    await observer.onAgentStart(ev({ ...base(), step: step("k1") }));
    await observer.onRouterStart(ev({ ...base(), step: step("k2") }));
    await observer.onActionStart(ev({ ...base(), step: step("k3") }));
    await clock.advance(ms(250));
    await observer.onAgentEnd(ev({ ...base(), step: step("k1"), costUsd: 0.0042 }));
    await observer.onRouterEnd(
      ev({ ...base(), step: step("k2"), output: { route: "support-agent", reason: "r" } }),
    );
    await observer.onActionEnd(ev({ ...base(), step: step("k3") }));
    await observer.onAgentEnd(ev({ ...base(), step: step("never-started") }));

    const events = (await read()).map((entry) => entry.event);
    expect(events.slice(0, 3).map((event) => event.kind)).toEqual([
      "step-started",
      "step-started",
      "step-started",
    ]);
    expect(events[0]).toEqual({ kind: "step-started", step: step("k1") });
    expect(events[3]).toStrictEqual({
      kind: "step-ended",
      step: step("k1"),
      costUsd: 0.0042,
      durationMs: 250,
    });
    expect(events[4]).toStrictEqual({
      kind: "step-ended",
      step: step("k2"),
      decision: "support-agent",
      durationMs: 250,
    });
    expect(events[5]).toMatchObject({ kind: "step-ended", durationMs: 250 });
    expect(events[6]).toStrictEqual({
      kind: "step-ended",
      step: step("never-started"),
      durationMs: 0,
    });
  });

  it("the start of a step is kept by its execution and its key: another execution's same key is another step", async () => {
    const { observer, clock, read } = world();

    await observer.onAgentStart(ev({ ...base(), step: step("k1") }));
    await clock.advance(ms(100));
    await observer.onAgentStart(ev({ ...base({ executionId: "c1" }), step: step("k1") }));
    await clock.advance(ms(50));
    await observer.onAgentEnd(ev({ ...base({ executionId: "c1" }), step: step("k1") }));
    await observer.onAgentEnd(ev({ ...base(), step: step("k1") }));
    await observer.onAgentEnd(ev({ ...base(), step: step("k1") }));

    const ended = (await read()).filter((entry) => entry.event.kind === "step-ended");
    expect(ended.map((entry) => (entry.event as { durationMs: number }).durationMs)).toEqual([
      50, 150, 0,
    ]);
  });

  it("a step's spend is told when its end says it, a known zero too, and left out when it does not — never 0 for not known", async () => {
    const { observer, read } = world();

    await observer.onAgentEnd(ev({ ...base(), step: step("a"), costUsd: 0.5 }));
    await observer.onRouterEnd(
      ev({ ...base(), step: step("b"), output: { route: "r", reason: "" }, costUsd: 0 }),
    );
    await observer.onActionEnd(ev({ ...base(), step: step("c"), output: {} }));

    const ended = (await read()).map((entry) => entry.event as { costUsd?: number });
    expect(ended[0]).toHaveProperty("costUsd", 0.5);
    expect(ended[1]).toHaveProperty("costUsd", 0);
    expect(ended[2]).not.toHaveProperty("costUsd");
  });

  it("a tool's end tells whether its result was cut", async () => {
    const { observer, read } = world();

    await observer.onToolEnd(ev({ ...base(), step: step(), isResultTruncated: true }));
    await observer.onToolEnd(ev({ ...base(), step: step(), isResultTruncated: false }));

    expect((await read()).map((entry) => entry.event)).toEqual([
      { kind: "tool-ended", step: step(), status: "succeeded", isResultTruncated: true },
      { kind: "tool-ended", step: step(), status: "succeeded", isResultTruncated: false },
    ]);
  });

  it("a directive is told by its id and outcome, and the agent it named when it named one", async () => {
    const { observer, read } = world();

    await observer.onExecutionSteered(
      ev(base({ steerId: "s1", outcome: SteerOutcome.Recorded, targetAgent: "desk-agent" })),
    );
    await observer.onExecutionSteered(ev(base({ steerId: "s2", outcome: SteerOutcome.Consumed })));

    expect((await read()).map((entry) => entry.event)).toStrictEqual([
      {
        kind: "execution-steered",
        steerId: "s1",
        outcome: SteerOutcome.Recorded,
        targetAgent: "desk-agent",
      },
      { kind: "execution-steered", steerId: "s2", outcome: SteerOutcome.Consumed },
    ]);
  });

  it("a lease takeover is told by its holder and tokens, in the tree it names, with no thread of its own", async () => {
    const { observer, read } = world();

    await observer.onExecutionLeaseTakeover(
      ev({
        tenantId: "t",
        rootExecutionId: "root-1",
        leaseExecutionId: "child-9",
        token: 4,
        previousToken: 3,
        holderInstanceId: "pod-b",
        reason: LeaseTakeoverReason.Recovered,
      }),
    );
    await observer.onExecutionLeaseTakeover(
      ev({
        tenantId: "t",
        rootExecutionId: "root-1",
        leaseExecutionId: "root-1",
        token: 1,
        holderInstanceId: "pod-a",
        reason: LeaseTakeoverReason.Recovered,
      }),
    );

    const [first, second] = await read();
    expect(first).toMatchObject({
      executionId: "child-9",
      workflow: "",
      event: {
        kind: "lease-takeover",
        leaseExecutionId: "child-9",
        token: 4,
        previousToken: 3,
        holderInstanceId: "pod-b",
        reason: LeaseTakeoverReason.Recovered,
      },
    });
    expect(second?.event).toStrictEqual({
      kind: "lease-takeover",
      leaseExecutionId: "root-1",
      token: 1,
      holderInstanceId: "pod-a",
      reason: LeaseTakeoverReason.Recovered,
    });
  });

  it("a takeover names its tree by the tenant and the root alone: no thread, no workflow of its own", async () => {
    const { observer, read, askedOf } = world();

    await observer.onExecutionLeaseTakeover(
      ev({
        tenantId: "t",
        rootExecutionId: "root-1",
        leaseExecutionId: "root-1",
        token: 1,
        holderInstanceId: "p",
        reason: LeaseTakeoverReason.Recovered,
      }),
    );
    await read();

    expect(askedOf).toStrictEqual([
      { tenantId: "t", rootExecutionId: "root-1", threadId: "", workflow: "" },
    ]);
  });

  it("a hand-over is told by its step's name, visit and key — nothing else of the step", async () => {
    const { observer, read } = world();

    await observer.onStepHandedOver(
      ev({
        ...base(),
        step: step("k9"),
        token: 5,
        holderInstanceId: "pod-c",
        reason: HandOverReason.LeaseLost,
        site: HandOverSite.Tool,
      }),
    );

    expect((await read())[0]?.event).toEqual({
      kind: "step-handed-over",
      step: { nodeId: "desk-agent", visitNumber: 2, idempotencyKey: "k9" },
      token: 5,
      holderInstanceId: "pod-c",
      reason: HandOverReason.LeaseLost,
      site: HandOverSite.Tool,
    });
  });

  it("a tree whose identity cannot be read is not recorded, and no hook fails for it", async () => {
    const { observer, read } = world(true);

    await observer.onExecutionStart(ev(base()));
    await observer.onExecutionLeaseTakeover(
      ev({
        tenantId: "t",
        rootExecutionId: "root-1",
        leaseExecutionId: "root-1",
        token: 1,
        holderInstanceId: "p",
        reason: LeaseTakeoverReason.Recovered,
      }),
    );
    await observer.onExecutionEnd(ev(base({ finish: { name: "f" } })));

    expect(await read()).toEqual([]);
  });
});
