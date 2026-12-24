/**
 * #1529 — `app.steer`: an operator's directive to a paused or running execution, read by the next `@Agent`
 * model call (or only by the agent it names) as a trusted `<system-reminder>`, recorded with who gave it in
 * the status history and the execution history (actor write guard, anonymised by `eraseData({ actorId })`),
 * never in a prompt or a checkpoint; a directive for an agent that never runs again is delivered to no other
 * and recorded `missed-target-agent`; refused with nothing written for a missing actor, another owner's
 * thread, an ended, cancelled, held or erased tree.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  ExecutionHistoryRepository,
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  ExecutionSteerStatus,
  HoldReason,
  StatusTrigger,
  SteerOutcome,
} from "../../src/index.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { ExecutionOutput } from "../../src/app/execution-output.js";
import { execute } from "../helpers/flow.js";
import { begun, parkedAtGate, scripted } from "./fixtures/steer-steps.js";
import {
  NoteDto,
  ResearchAgent,
  SteerApplication,
  SteerGate,
  SteerParentApplication,
  SteerParentStart,
  steerSeen,
  SteerStart,
  SummaryAgent,
} from "./fixtures/steer.workflow.js";

const test = testWith(SteerApplication);
const ACTOR = { id: "ops-lead", orgId: "ops" } as const;
const DIRECTIVE = "Answer in bullet points";

beforeEach(() => {
  steerSeen.events.length = 0;
  delete steerSeen.open;
  delete steerSeen.started;
});

const textOf = (value: unknown): string => JSON.stringify(value);

/** The tree of a thread's execution. */
const treeOf = (output: ExecutionOutput) => ({
  tenantId: DEFAULT_TENANT_ID,
  rootExecutionId: output.executionId,
});

describe("#1529 AC1: a directive reaches the next agent once, attributed and audited", () => {
  test("delivers the directive to a running execution's next model call, as a trusted reminder with no actor, once", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel);
    const started = begun();
    const run = execute(app, SteerStart, { text: "research it" });
    const thread = await started;

    const steered = await app.steer(thread, { actor: ACTOR, instruction: DIRECTIVE });
    steerSeen.open?.();
    const done = await run;

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(steered).toMatchObject({ executionId: done.executionId, unpaused: false });
    expect(steered.steerId).toMatch(/^steer-/u);
    const research = mockModel(ResearchAgent).requests;
    expect(research).toHaveLength(2);
    expect(textOf(research[0])).not.toContain("Operator directive");
    const delivered = textOf(research[1]);
    expect(delivered).toMatch(/<system-reminder token=\\"[0-9a-f]{16}\\">/u);
    expect(delivered).toContain(`Operator directive: ${DIRECTIVE}`);
    expect(delivered).not.toContain(ACTOR.id);
    expect(textOf(mockModel(SummaryAgent).requests)).not.toContain("Operator directive");
    const leases = app.resolve(ExecutionLeaseRepository);
    expect(await leases.pendingSteerOf(treeOf(done))).toBeUndefined();
  });

  test("steers a paused execution with unpause: the tree continues, prior steps are not re-run, the directive is read once; status and execution history name the actor; observers hear recorded and consumed; eraseData({ actorId }) anonymises it", async ({
    app,
    mockModel,
  }) => {
    mockModel(ResearchAgent).thenReturn(
      callTool(SteerGate, { text: "a" }),
      replyWith(NoteDto, { text: "found" }),
    );
    mockModel(SummaryAgent).thenReturn(replyWith(NoteDto, { text: "- summary" }));
    const { thread, parked } = await parkedAtGate(app);
    expect(parked).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });

    const steered = await app.steer(thread, {
      actor: ACTOR,
      instruction: DIRECTIVE,
      unpause: true,
    });

    expect(steered).toMatchObject({ executionId: parked.executionId, unpaused: true });
    // the research agent answered before the park: its steps are not run again, the summary agent reads it
    expect(mockModel(ResearchAgent).requests).toHaveLength(2);
    const summary = mockModel(SummaryAgent).requests;
    expect(summary).toHaveLength(1);
    expect(textOf(summary[0])).toContain(`Operator directive: ${DIRECTIVE}`);
    expect(textOf(summary[0])).not.toContain(ACTOR.id);
    const history = await app.getStatusHistory(thread);
    const steerRow = history.find((row) => row.trigger === StatusTrigger.Steer);
    expect(steerRow).toMatchObject({
      actor: ACTOR.id,
      reason: `steer ${steered.steerId}`,
      fromStatus: "externally-paused",
      toStatus: "externally-paused",
    });
    // the pause was lifted by the operator who steered, not by nobody (#1626 F4)
    const lifted = history.find((row) => row.trigger === StatusTrigger.Unpause);
    expect(lifted?.actor).toBe(ACTOR.id);
    expect(history.at(-1)?.toStatus).toBe("finished");
    const record = await app
      .resolve(ExecutionHistoryRepository)
      .findByTenantIdAndExecutionId(DEFAULT_TENANT_ID, parked.executionId);
    expect(record?.steers).toEqual([
      expect.objectContaining({
        steerId: steered.steerId,
        status: ExecutionSteerStatus.Consumed,
        actor: ACTOR,
        consumedBy: "summary-agent",
        consumedByExecutionId: parked.executionId,
      }),
    ]);
    expect(steerSeen.events.map((event) => [event.steerId, event.outcome])).toEqual([
      [steered.steerId, SteerOutcome.Recorded],
      [steered.steerId, SteerOutcome.Consumed],
    ]);
    expect(textOf(steerSeen.events)).not.toContain(ACTOR.id);
    expect(textOf(steerSeen.events)).not.toContain(DIRECTIVE);

    const report = await app.eraseData({ actorId: ACTOR.id });
    const pseudonym = report.selector.actorPseudonym;
    const erasedRow = (await app.getStatusHistory(thread)).find(
      (row) => row.trigger === StatusTrigger.Steer,
    );
    expect(erasedRow?.actor).toBe(pseudonym);
    const erased = await app
      .resolve(ExecutionHistoryRepository)
      .findByTenantIdAndExecutionId(DEFAULT_TENANT_ID, parked.executionId);
    expect(erased?.steers?.[0]?.actor?.id).toBe(pseudonym);
    expect(textOf(erased)).not.toContain(ACTOR.id);
  });

  test("a second directive before any agent read the first supersedes it: only the second is delivered", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel);
    const { thread } = await parkedAtGate(app);

    const first = await app.steer(thread, { actor: ACTOR, instruction: "first directive" });
    const second = await app.steer(thread, {
      actor: ACTOR,
      instruction: "second directive",
      unpause: true,
    });

    const summary = textOf(mockModel(SummaryAgent).requests);
    expect(summary).toContain("second directive");
    expect(summary).not.toContain("first directive");
    expect(steerSeen.events.map((event) => [event.steerId, event.outcome])).toEqual([
      [first.steerId, SteerOutcome.Recorded],
      [second.steerId, SteerOutcome.Recorded],
      [first.steerId, SteerOutcome.Superseded],
      [second.steerId, SteerOutcome.Consumed],
    ]);
  });
});

describe("#1529 AC2: a directive for an agent never reaches another", () => {
  test("skips wrong @Agent and records steer-missed-target-agent on finish", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel);
    const { thread, parked } = await parkedAtGate(app);

    const steered = await app.steer(thread, {
      actor: ACTOR,
      instruction: "Only for research",
      agent: ResearchAgent,
      unpause: true,
    });

    expect(steered.unpaused).toBe(true);
    expect(textOf(mockModel(SummaryAgent).requests)).not.toContain("Only for research");
    const [record] = await app
      .resolve(ExecutionRecordRepository)
      .lastTurns(DEFAULT_TENANT_ID, thread, 1);
    expect(record?.status).toBe("answered");
    expect(steerSeen.events.map((event) => event.outcome)).toEqual([
      SteerOutcome.Recorded,
      SteerOutcome.MissedTargetAgent,
    ]);
    expect(steerSeen.events[1]).toMatchObject({ targetAgent: "research-agent" });
    const kept = await app
      .resolve(ExecutionHistoryRepository)
      .findByTenantIdAndExecutionId(DEFAULT_TENANT_ID, parked.executionId);
    expect(kept?.steers?.[0]).toMatchObject({
      status: ExecutionSteerStatus.MissedTargetAgent,
      targetAgent: "research-agent",
    });
    expect(
      await app.resolve(ExecutionLeaseRepository).pendingSteerOf(treeOf(parked)),
    ).toBeUndefined();
  });

  test("a directive naming the summary agent by name is read by it, not by the research agent", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel);
    const started = begun();
    const run = execute(app, SteerStart, { text: "research it" });
    const thread = await started;

    await app.steer(thread, {
      actor: ACTOR,
      instruction: "For the summary",
      agent: "summary-agent",
    });
    steerSeen.open?.();
    await run;

    expect(textOf(mockModel(ResearchAgent).requests)).not.toContain("For the summary");
    expect(textOf(mockModel(SummaryAgent).requests)).toContain("For the summary");
  });
});

describe("#1529 AC3: refuses missing actor, wrong owner, held/cancelled/erased trees", () => {
  test("a call without an actor, with a blank one, an empty instruction or an unknown agent is refused before anything is read", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel, false);
    const { thread, parked } = await parkedAtGate(app);
    const refusedWith = async (options: object): Promise<void> => {
      await expect(app.steer(thread, options as never)).rejects.toBeInstanceOf(
        ValidationError.DtoInvalid,
      );
    };

    await refusedWith({ instruction: DIRECTIVE });
    await refusedWith({ actor: { id: "  " }, instruction: DIRECTIVE });
    await refusedWith({ actor: ACTOR, instruction: "  " });
    await refusedWith({ actor: ACTOR, instruction: DIRECTIVE, agent: "nobody-agent" });
    await refusedWith({ actor: ACTOR, instruction: DIRECTIVE, agent: SteerGate });
    await refusedWith({ actor: ACTOR, instruction: "x".repeat(16_385) });

    expect(
      await app.resolve(ExecutionLeaseRepository).pendingSteerOf(treeOf(parked)),
    ).toBeUndefined();
    expect(
      (await app.getStatusHistory(thread)).some((row) => row.trigger === StatusTrigger.Steer),
    ).toBe(false);
    expect(steerSeen.events).toEqual([]);
  });

  test("another owner's thread, an ended thread and a cancelled one are refused, nothing written", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel);
    const started = begun();
    const run = execute(app, SteerStart, { text: "x" }, { ownerId: "alice" });
    const thread = await started;
    await expect(
      app.steer(thread, { actor: ACTOR, instruction: DIRECTIVE, ownerId: "mallory" }),
    ).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
    steerSeen.open?.();
    const done = await run;
    await expect(
      app.steer(thread, { actor: ACTOR, instruction: DIRECTIVE, ownerId: "alice" }),
    ).rejects.toBeInstanceOf(ExecutionError.AlreadyTerminal);

    expect(
      await app.resolve(ExecutionLeaseRepository).pendingSteerOf(treeOf(done)),
    ).toBeUndefined();
    expect(
      (await app.getStatusHistory(thread)).some((row) => row.trigger === StatusTrigger.Steer),
    ).toBe(false);
    expect(steerSeen.events).toEqual([]);
  });

  test("a held tree and an erased one refuse the steer with nothing written", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel, false);
    const { thread, parked } = await parkedAtGate(app);
    const leases = app.resolve(ExecutionLeaseRepository);

    await leases.raiseFrameworkHold(treeOf(parked), { reason: HoldReason.CheckpointUnreadable });
    await expect(
      app.steer(thread, { actor: ACTOR, instruction: DIRECTIVE }),
    ).rejects.toBeInstanceOf(ExecutionError.Held);
    await leases.markErased(treeOf(parked));
    await expect(
      app.steer(thread, { actor: ACTOR, instruction: DIRECTIVE }),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);

    expect(await leases.pendingSteerOf(treeOf(parked))).toBeUndefined();
    expect(
      (await app.getStatusHistory(thread)).some((row) => row.trigger === StatusTrigger.Steer),
    ).toBe(false);
    expect(steerSeen.events).toEqual([]);
  });

  test("a cancelled thread takes no directive", async ({ app, mockModel }) => {
    scripted(mockModel, false);
    const { thread, parked } = await parkedAtGate(app);
    await app.cancel(thread);

    await expect(
      app.steer(thread, { actor: ACTOR, instruction: DIRECTIVE }),
    ).rejects.toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect(
      await app.resolve(ExecutionLeaseRepository).pendingSteerOf(treeOf(parked)),
    ).toBeUndefined();
  });
});

describe("#1529: races with the tree's other moves", () => {
  test("a directive left unread by a cancel is cleared and told missed — no directive outlives its tree", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel, false);
    const { thread, parked } = await parkedAtGate(app);
    const steered = await app.steer(thread, { actor: ACTOR, instruction: DIRECTIVE });

    await app.cancel(thread);

    expect(
      await app.resolve(ExecutionLeaseRepository).pendingSteerOf(treeOf(parked)),
    ).toBeUndefined();
    expect(steerSeen.events.map((event) => [event.steerId, event.outcome])).toEqual([
      [steered.steerId, SteerOutcome.Recorded],
      [steered.steerId, SteerOutcome.MissedTargetAgent],
    ]);
    // a later steer of the cancelled thread is refused, nothing written
    await expect(
      app.steer(thread, { actor: ACTOR, instruction: DIRECTIVE }),
    ).rejects.toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect(
      await app.resolve(ExecutionLeaseRepository).pendingSteerOf(treeOf(parked)),
    ).toBeUndefined();
  });
});

const twoInstances = testWith(SteerApplication, { instances: 2 });

describe("#1529: a directive given on another instance", () => {
  twoInstances(
    "is read by the instance that runs the tree, at its next model call",
    async ({ apps, mockModel }) => {
      scripted(mockModel);
      const [runner, operator] = apps;
      if (runner === undefined || operator === undefined) throw new Error("two instances");
      const started = begun();
      const run = execute(runner, SteerStart, { text: "research it" });
      const thread = await started;

      const steered = await operator.steer(thread, { actor: ACTOR, instruction: DIRECTIVE });
      steerSeen.open?.();
      const done = await run;

      expect(done.executionId).toBe(steered.executionId);
      expect(textOf(mockModel(ResearchAgent).requests[1])).toContain(
        `Operator directive: ${DIRECTIVE}`,
      );
    },
  );
});

const parented = testWith(SteerParentApplication);

describe("#1529: a child workflow's agents read their root's directive", () => {
  parented(
    "a directive on the root's thread naming the child's agent is read by it, attributed to the child's execution",
    async ({ app, mockModel }) => {
      scripted(mockModel);
      const started = begun();
      const run = execute(app, SteerParentStart, { text: "research it" });
      const thread = await started;

      const steered = await app.steer(thread, {
        actor: ACTOR,
        instruction: DIRECTIVE,
        agent: SummaryAgent,
      });
      steerSeen.open?.();
      const done = await run;

      expect(done.status).toBe(ExecutionStatus.Finished);
      expect(steered.executionId).toBe(done.executionId);
      expect(textOf(mockModel(ResearchAgent).requests)).not.toContain("Operator directive");
      expect(textOf(mockModel(SummaryAgent).requests)).toContain(
        `Operator directive: ${DIRECTIVE}`,
      );
      const consumed = steerSeen.events.find((event) => event.outcome === SteerOutcome.Consumed);
      expect(consumed).toMatchObject({
        consumedBy: "summary-agent",
        rootExecutionId: done.executionId,
      });
      expect(consumed?.consumedByExecutionId).not.toBe(done.executionId);
    },
  );
});
