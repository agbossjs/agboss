/**
 * #1529: `steerThread` on its parts (the stores and the workflow's deps faked): which record is the thread's
 * live root, the directive as the fence row gets it (masked, sealed for its own tree and id, no actor), the
 * status-history row it asks for, what it tells, and `unpause` — lifted with the caller's tenant and owner
 * only when the thread is frozen from outside.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { leftByChange } from "../../src/core/made-change.js";
import { SteerOutcome } from "../../src/core/observability.js";
import { IdGenerator } from "../../src/infrastructure/clock.js";
import { steerThread } from "../../src/app/steer-thread.js";
import { openedInstructionOf } from "../../src/app/steer-seal.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { testFrame } from "../helpers/frame.js";
import type { PendingSteer, SteerRecording } from "../../src/infrastructure/execution-steer.js";
import { openAmong } from "./support/open-roots.js";

vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: (state: { readonly runId: string; readonly startedVersion: string }) => ({
    executionId: state.runId,
    startedVersion: state.startedVersion,
  }),
}));

const KEYS = { key: "the-pii-secret" };

interface Record_ {
  readonly runId: string | null;
  readonly workflow: string;
  readonly status: string;
  readonly configVersion?: string | null;
}

/** The parts of a workflow `steer-workflow` 2.0.0 whose thread has `records` (oldest first). */
function partsOf(
  records: readonly Record_[],
  options: { readonly paused?: boolean; readonly superseded?: PendingSteer } = {},
) {
  const recorded: { tree: unknown; recording: SteerRecording }[] = [];
  const told: unknown[] = [];
  const history: unknown[] = [];
  const unpause = vi.fn(() => Promise.resolve({}));
  const admitted: unknown[] = [];
  const parts = {
    admit: (request: unknown, checks: () => Promise<unknown>) => {
      admitted.push(request);
      return checks();
    },
    known: vi.fn(() => Promise.resolve()),
    leases: {
      recordSteer: (tree: unknown, recording: SteerRecording) => {
        recorded.push({ tree, recording });
        return Promise.resolve(
          options.superseded === undefined ? {} : { superseded: options.superseded },
        );
      },
      pauseOf: () =>
        Promise.resolve(options.paused === true ? { pause: { mode: "after-step" } } : {}),
    },
    unpause,
    deps: {
      config: { name: "steer-workflow", version: "2.0.0", agents: {} },
      graph: { type: Symbol("workflow"), nodes: new Map() },
      turns: {
        findOpenRootsByThread: () => Promise.resolve(openAmong(records)),
        findByTenantIdAndRunId: (_tenant: string, runId: string) =>
          Promise.resolve(records.find((one) => one.runId === runId)),
      },
      container: {
        get: (token: unknown) => {
          if (token !== IdGenerator) throw new Error("only the id generator");
          return { newThreadId: () => "7", newExecutionId: () => "8" };
        },
      },
      pii: {
        observability: { value: (text: unknown) => Promise.resolve(`masked(${String(text)})`) },
      },
      observer: { onExecutionSteered: (event: unknown) => told.push(event) },
      steering: {
        leases: {},
        seal: KEYS,
        history: {
          recordSteer: (_t: string, _e: string, entry: unknown) => {
            history.push(entry);
            return Promise.resolve(true);
          },
        },
        clock: { now: () => new Date("2026-12-13T10:00:00.000Z") },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
    },
  };
  return { parts: parts as never, recorded, told, history, unpause, known: parts.known, admitted };
}

const OWN_PAUSED = { runId: "run-2", workflow: "steer-workflow", status: "paused" };
const CALL = { actor: { id: "ops-lead", orgId: "ops" }, instruction: "do x" };

describe("#1529: steerThread", () => {
  it("records on the newest live root of its own workflow — never another workflow's, a record of no run, or an ended one — its version the record's", async () => {
    const { parts, recorded, told } = partsOf([
      { runId: "run-1", workflow: "steer-workflow", status: "running", configVersion: "1.0.0" },
      { runId: "run-2", workflow: "steer-workflow", status: "paused", configVersion: "1.5.0" },
      { runId: "run-x", workflow: "other-workflow", status: "running" },
      { runId: null, workflow: "steer-workflow", status: "running" },
      { runId: "run-3", workflow: "steer-workflow", status: "answered" },
    ]);

    const output = await steerThread(parts, "thread-1", CALL);

    expect(output).toStrictEqual({ executionId: "run-2", steerId: "steer-7", unpaused: false });
    expect(recorded.map((one) => one.tree)).toStrictEqual([
      { tenantId: "default", rootExecutionId: "run-2" },
    ]);
    expect(told[0]).toMatchObject({ executionId: "run-2", startedVersion: "1.5.0" });
  });

  it("a record that names no version continues on the workflow's", async () => {
    const { parts, told } = partsOf([{ ...OWN_PAUSED, configVersion: null }]);

    await steerThread(parts, "thread-1", CALL);

    expect(told[0]).toMatchObject({ startedVersion: "2.0.0" });
  });

  it("asks the store for the masked directive with a seal of the raw one bound to its tree and id, its owner, and a status row naming the actor's id — never the instruction or the actor on the row", async () => {
    const { parts, recorded, history, known, admitted } = partsOf([OWN_PAUSED]);

    await steerThread(parts, "thread-1", { ...CALL, ownerId: "alice", agent: undefined });

    const recording = recorded[0]?.recording;
    if (recording === undefined) throw new Error("recorded once");
    const { sealedInstruction, ...kept } = recording.steer;
    expect(kept).toStrictEqual({
      steerId: "steer-7",
      maskedInstruction: "masked(do x)",
      createdAt: "2026-12-13T10:00:00.000Z",
    });
    const site = { tenantId: "default", rootExecutionId: "run-2", steerId: "steer-7" };
    expect(openedInstructionOf(KEYS, site, sealedInstruction ?? "")).toBe("do x");
    expect(recording.ownerId).toBe("alice");
    expect(recording.transition).toStrictEqual({
      tenantId: "default",
      threadId: "thread-1",
      actor: "ops-lead",
      reason: "steer steer-7",
    });
    expect(admitted).toStrictEqual([
      { operation: "steer", tenantId: "default", threadId: "thread-1" },
    ]);
    expect(known).toHaveBeenCalledWith({
      tenantId: "default",
      threadId: "thread-1",
      ownerId: "alice",
    });
    expect(history).toStrictEqual([
      {
        steerId: "steer-7",
        status: "pending",
        createdAt: "2026-12-13T10:00:00.000Z",
        actor: { id: "ops-lead", orgId: "ops" },
      },
    ]);
  });

  it("tells the recording, then the directive it replaced as superseded", async () => {
    const superseded = {
      steerId: "steer-0",
      maskedInstruction: "x",
      createdAt: "t",
      targetAgent: "a",
    };
    const { parts, told } = partsOf([OWN_PAUSED], { superseded });

    await steerThread(parts, "thread-1", CALL);

    expect(told).toStrictEqual([
      {
        executionId: "run-2",
        startedVersion: "2.0.0",
        steerId: "steer-7",
        outcome: SteerOutcome.Recorded,
      },
      {
        executionId: "run-2",
        startedVersion: "2.0.0",
        steerId: "steer-0",
        outcome: SteerOutcome.Superseded,
        targetAgent: "a",
      },
    ]);
  });

  it("a thread with no live execution is refused, nothing recorded", async () => {
    const { parts, recorded } = partsOf([
      { runId: "run-3", workflow: "steer-workflow", status: "answered" },
    ]);

    await expect(steerThread(parts, "thread-1", CALL)).rejects.toThrow(
      new ExecutionError.AlreadyTerminal({
        message: 'thread "thread-1" has no live execution: it takes no directive',
      }),
    );
    expect(recorded).toEqual([]);
  });

  it("unpause lifts an operator's pause as the operator who steers (#1626 F4), with the caller's tenant and owner; a thread not frozen from outside is left as it is", async () => {
    const frozen = partsOf([OWN_PAUSED], { paused: true });
    const lifted = await steerThread(frozen.parts, "thread-1", {
      ...CALL,
      tenantId: "default",
      ownerId: "alice",
      unpause: true,
    });
    expect(lifted.unpaused).toBe(true);
    expect(frozen.unpause.mock.calls).toStrictEqual([
      ["thread-1", { tenantId: "default", ownerId: "alice", actor: CALL.actor }],
    ]);

    const bare = partsOf([OWN_PAUSED], { paused: true });
    await steerThread(bare.parts, "thread-1", { ...CALL, unpause: true });
    expect(bare.unpause.mock.calls).toStrictEqual([["thread-1", { actor: CALL.actor }]]);

    const running = partsOf([OWN_PAUSED]);
    expect(
      (await steerThread(running.parts, "thread-1", { ...CALL, unpause: true })).unpaused,
    ).toBe(false);
    expect(running.unpause).not.toHaveBeenCalled();
    const asked = partsOf([OWN_PAUSED], { paused: true });
    expect((await steerThread(asked.parts, "thread-1", CALL)).unpaused).toBe(false);
    expect(asked.unpause).not.toHaveBeenCalled();
  });
});

describe("#1626 G2: what a failed steer left behind", () => {
  it("a refusal of its unpause comes after the directive was recorded, and is marked so", async () => {
    const { parts, recorded, unpause } = partsOf([OWN_PAUSED], { paused: true });
    const error = new PauseError.NotPaused({ message: "lifted by another" });
    unpause.mockRejectedValue(error);
    await expect(steerThread(parts, "thread-1", { ...CALL, unpause: true })).rejects.toBe(error);
    expect(recorded).toHaveLength(1);
    expect(leftByChange(error)).toBe(true);
  });

  it("a thread with no live execution refused it before anything was recorded", async () => {
    const { parts, recorded } = partsOf([]);
    const error: unknown = await steerThread(parts, "thread-1", CALL).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect(recorded).toEqual([]);
    expect(leftByChange(error)).toBe(false);
  });

  it("refuses unpause from inside the execution's own frame before recording, while leaving steer without unpause allowed (#1857)", async () => {
    const spec = testFrame();
    const tenant = Object.create(spec.execution.tenant, {
      tenantId: { value: "default", enumerable: true },
    }) as typeof spec.execution.tenant;
    const own = {
      ...spec,
      execution: { ...spec.execution, executionId: "run-2", tenant },
    };
    const withUnpause = partsOf([OWN_PAUSED], { paused: true });
    await expect(
      runInFrame(own, () => steerThread(withUnpause.parts, "thread-1", { ...CALL, unpause: true })),
    ).rejects.toBeInstanceOf(PauseError.OwnExecution);
    expect(withUnpause.recorded).toEqual([]);

    const withoutUnpause = partsOf([OWN_PAUSED], { paused: true });
    const plain = await runInFrame(own, () => steerThread(withoutUnpause.parts, "thread-1", CALL));
    expect(plain.unpaused).toBe(false);
    expect(withoutUnpause.recorded).toHaveLength(1);

    const explicitFalse = partsOf([OWN_PAUSED], { paused: true });
    const notLifted = await runInFrame(own, () =>
      steerThread(explicitFalse.parts, "thread-1", { ...CALL, unpause: false }),
    );
    expect(notLifted.unpaused).toBe(false);
    expect(explicitFalse.recorded).toHaveLength(1);
  });
});
