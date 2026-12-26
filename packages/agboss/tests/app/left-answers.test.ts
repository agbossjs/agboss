/**
 * #786: the answer of a withdrawn branch, recorded while the tree went on and rests at another pause: no step is left to take
 * it, so the sweep closes it as not taken — else an autoscaler keeps a worker for it for ever. An answer an interrupt still
 * waits for is never closed, nor any when the checkpoint shows no interrupt at all.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../src/app/app-deps.js";
import { closeLeftAnswers } from "../../src/app/left-answers.js";
import { RandomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import {
  NO_RECIPIENTS,
  PauseResolution,
  PauseStatus,
} from "../../src/infrastructure/pause-record.js";
import { APPROVED_BY_MANAGER, pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { asFixture } from "../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({ waitingInterruptsOf: vi.fn() }));
vi.mock("../../src/run/waiting-pauses.js", async (original) => ({
  ...(await original<object>()),
  waitingInterruptsOf: mocks.waitingInterruptsOf,
}));
vi.mock("../../src/run/run-budgets.js", async (original) => ({
  ...(await original<object>()),
  readingGraphOf: () => "graph",
}));

const AT = new Date("2026-01-05T11:00:00.000Z");
const TREE = { tenantId: "default", runId: "run-1", threadId: "thread-1", startedVersion: "1" };

/** The tree's pauses by id: answered and not taken, or still pending. */
async function restingWith(planted: Readonly<Record<string, "resolved" | "pending">>) {
  const pauses = new InMemoryPausedExecutionRepository();
  const answers = new InMemoryExecutionRecordRepository(
    new VirtualClock(),
    new RandomIdGenerator(),
  );
  for (const [id, state] of Object.entries(planted)) {
    await pauses.findOrCreateByStepKey(pauseOf(id, `run-1:clerk-agent:1:${id}`));
    if (state === "resolved")
      await pauses.resolveByTenantIdAndPauseId(
        "default",
        id,
        APPROVED_BY_MANAGER,
        AT,
        NO_RECIPIENTS,
      );
  }
  const statusOf = async (id: string) =>
    (await pauses.findByTenantIdAndPauseId("default", id))?.status;
  return { pauses, answers, deps: asFixture<AppDeps>({ pause: { pauses, answers } }), statusOf };
}

const waitingAt = (...pauseIds: readonly string[]): void => {
  mocks.waitingInterruptsOf.mockResolvedValue(
    pauseIds.map((pauseId) => ({ interruptId: `i-${pauseId}`, pauseId, via: [] })),
  );
};

beforeEach(() => {
  mocks.waitingInterruptsOf.mockReset();
});

describe("#786: closeLeftAnswers", () => {
  it("closes the answer no interrupt waits for, its answer kept and logged as not taken; the pause the tree rests at is left alone", async () => {
    const { pauses, answers, deps, statusOf } = await restingWith({
      left: "resolved",
      next: "pending",
    });
    waitingAt("next");

    await closeLeftAnswers(deps, TREE, AT);

    expect(await pauses.findByTenantIdAndPauseId("default", "left")).toMatchObject({
      status: PauseStatus.Cancelled,
      resolution: PauseResolution.Cancelled,
      answer: APPROVED_BY_MANAGER,
      resolvedAt: AT,
    });
    expect(await statusOf("next")).toBe(PauseStatus.Pending);
    const logged = await answers.findPauseAnswersByTenantIdAndRootExecutionId("default", "run-1");
    expect(logged).toHaveLength(1);
    expect(mocks.waitingInterruptsOf).toHaveBeenCalledExactlyOnceWith("graph", TREE);
  });

  it("a pending pause no interrupt names is not an answer: left alone without writing", async () => {
    const { pauses, deps, statusOf } = await restingWith({ other: "pending", next: "pending" });
    const closeUntaken = vi.spyOn(pauses, "closeUntakenByTenantIdAndPauseId");
    waitingAt("next");

    await closeLeftAnswers(deps, TREE, AT);

    expect(await statusOf("other")).toBe(PauseStatus.Pending);
    expect(closeUntaken).not.toHaveBeenCalled();
  });

  it("an interrupt naming a pause absent from the store is ignored while closing unwaited answers", async () => {
    const { deps, statusOf } = await restingWith({ left: "resolved", next: "pending" });
    waitingAt("missing", "next");

    await closeLeftAnswers(deps, TREE, AT);

    expect(await statusOf("left")).toBe(PauseStatus.Cancelled);
    expect(await statusOf("next")).toBe(PauseStatus.Pending);
  });

  it("an answer an interrupt still waits for is never closed", async () => {
    const { deps, statusOf } = await restingWith({ taken: "resolved", next: "pending" });
    waitingAt("taken", "next");

    await closeLeftAnswers(deps, TREE, AT);

    expect(await statusOf("taken")).toBe(PauseStatus.Resolved);
  });

  it("the interrupt names the first pause of a reassigned approval: the answer of the live one is waited for", async () => {
    const { pauses, deps, statusOf } = await restingWith({ live: "resolved" });
    const found = pauses.findAllByTenantIdAndRootExecutionId.bind(pauses);
    vi.spyOn(pauses, "findAllByTenantIdAndRootExecutionId").mockImplementation(async (...tree) => [
      { ...pauseOf("first"), status: PauseStatus.Cancelled, reassignedTo: "live" },
      ...(await found(...tree)),
    ]);
    waitingAt("first");

    await closeLeftAnswers(deps, TREE, AT);

    expect(await statusOf("live")).toBe(PauseStatus.Resolved);
  });

  it("a checkpoint that shows no interrupt proves nothing: no answer is closed", async () => {
    const { deps, statusOf } = await restingWith({ left: "resolved" });
    waitingAt();

    await closeLeftAnswers(deps, TREE, AT);

    expect(await statusOf("left")).toBe(PauseStatus.Resolved);
  });

  it("an application with no pauses reads nothing", async () => {
    await closeLeftAnswers(asFixture<AppDeps>({}), TREE, AT);

    expect(mocks.waitingInterruptsOf).not.toHaveBeenCalled();
  });
});
