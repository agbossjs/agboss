/**
 * #1614 / #1890 / review 0.1.4 C3 — unit tests for `openedRecord`, `parkInitialRun`, and
 * `failedOnThread` in `src/run/append-on-thread.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { failedOnThread, openedRecord, parkInitialRun } from "../../src/run/append-on-thread.js";
import type { PassBudgets } from "../../src/run/run-budgets.js";
import type { AgentExecutionDeps } from "../../src/run/types.js";
import type { NewTurn } from "../../src/turns/index.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const MOCKS = vi.hoisted(() => ({
  stampStart: vi.fn(() => Promise.resolve()),
  newRunId: vi.fn(() => Promise.resolve("gen-run-id")),
  openThread: vi.fn(),
  turnTaskOf: vi.fn(() => Promise.resolve("task-text")),
  executionGraphOf: vi.fn(),
  initialOf: vi.fn((_deps: unknown, args: Record<string, unknown>) => ({ ...args })),
  streamConfig: vi.fn((_deps: unknown, ids: Record<string, unknown>) => ({ configurable: ids })),
  forkRunOf: vi.fn(),
  validStartInput: vi.fn((_start: unknown, payload: unknown) => payload),
  startNamed: vi.fn(() => ({ name: "start" })),
}));

vi.mock("../../src/run/build-stamp.js", () => ({ stampStart: MOCKS.stampStart }));
vi.mock("../../src/run/new-run-id.js", () => ({ newRunId: MOCKS.newRunId }));
vi.mock("../../src/run/thread.js", () => ({ openThread: MOCKS.openThread }));
vi.mock("../../src/run/stateless-task.js", () => ({ turnTaskOf: MOCKS.turnTaskOf }));
vi.mock("../../src/flow/runtime/build.js", () => ({ executionGraphOf: MOCKS.executionGraphOf }));
vi.mock("../../src/run/fork-run.js", () => ({
  forkRunOf: MOCKS.forkRunOf,
  initialOf: MOCKS.initialOf,
}));
vi.mock("../../src/flow/runtime/start-input.js", () => ({
  startNamed: MOCKS.startNamed,
  validStartInput: MOCKS.validStartInput,
}));
vi.mock("../../src/run/stream-config.js", () => ({ streamConfig: MOCKS.streamConfig }));
vi.mock("../../src/run/versions.js", () => ({
  executionVersions: () => ({ workflowVersion: "1", startedVersion: "1" }),
}));

const baseTurn = (overrides: Partial<NewTurn> = {}): NewTurn =>
  asFixture<NewTurn>({
    tenantId: "acme",
    threadId: "th-1",
    runId: "r-1",
    workflow: "wf",
    task: "hello",
    status: "running",
    ...overrides,
  });

const makeDeps = (turns: {
  append: ReturnType<typeof vi.fn>;
  createThread?: ReturnType<typeof vi.fn>;
  threadOwner?: ReturnType<typeof vi.fn>;
}) =>
  asFixture<AgentExecutionDeps<string>>({
    config: { name: "wf", version: "1" },
    graph: { nodes: new Map() },
    buildStamp: { kind: "stamp" },
    lease: { token: 1 },
    turns: {
      append: turns.append,
      createThread: turns.createThread ?? vi.fn(() => Promise.resolve()),
      threadOwner: turns.threadOwner ?? vi.fn(() => Promise.resolve(undefined)),
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  MOCKS.forkRunOf.mockReturnValue(undefined);
  MOCKS.openThread.mockResolvedValue({ threadId: "opened-thread" });
});

describe("append-on-thread", () => {
  it("openedRecord returns queued turn id after stamping without appending a second record", async () => {
    const append = vi.fn();
    const deps = makeDeps({ append });
    const id = await openedRecord(
      deps,
      baseTurn(),
      { runId: "r-1", isNewThread: false, ownerId: "u-1", signal: undefined },
      "q-1",
    );
    expect(id).toBe("q-1");
    expect(MOCKS.stampStart).toHaveBeenCalledWith(deps.buildStamp, "acme", "r-1", deps.lease);
    expect(append).not.toHaveBeenCalled();
  });

  it("appendedOnThread recreates only a swept tombstone of the same owner or a missing minted thread, never when aborted", async () => {
    const boom = new Error("missing thread");
    const createThread = vi.fn(() => Promise.resolve());

    // mismatched tombstone owner -> rethrows
    const appendMismatch = vi.fn().mockRejectedValueOnce(boom);
    const depsMismatch = makeDeps({
      append: appendMismatch,
      createThread,
      threadOwner: vi.fn().mockResolvedValueOnce({ isSwept: true, owner: "other-owner" }),
    });
    await expect(
      openedRecord(depsMismatch, baseTurn(), {
        runId: "r-1",
        isNewThread: false,
        ownerId: "u-1",
        signal: undefined,
      }),
    ).rejects.toBe(boom);
    expect(appendMismatch).toHaveBeenCalledWith(baseTurn(), undefined, { ownerId: "u-1" });
    expect(createThread).not.toHaveBeenCalled();

    // existing non-swept thread on minted run -> rethrows and does not recreate
    const appendExisting = vi.fn().mockRejectedValueOnce(boom);
    const depsExisting = makeDeps({
      append: appendExisting,
      createThread,
      threadOwner: vi.fn().mockResolvedValueOnce({ isSwept: false, owner: "other" }),
    });
    await expect(
      openedRecord(depsExisting, baseTurn(), {
        runId: "r-1",
        isNewThread: true,
        ownerId: "u-1",
        signal: undefined,
      }),
    ).rejects.toBe(boom);
    expect(createThread).not.toHaveBeenCalled();

    // missing thread on non-minted run -> rethrows
    const appendNonMint = vi.fn().mockRejectedValueOnce(boom);
    const depsNonMint = makeDeps({
      append: appendNonMint,
      createThread,
      threadOwner: vi.fn().mockResolvedValueOnce(undefined),
    });
    await expect(
      openedRecord(depsNonMint, baseTurn(), {
        runId: "r-1",
        isNewThread: false,
        ownerId: "u-1",
        signal: undefined,
      }),
    ).rejects.toBe(boom);

    // aborted signal on minted thread -> rethrows
    const appendAborted = vi.fn().mockRejectedValueOnce(boom);
    const depsAborted = makeDeps({
      append: appendAborted,
      createThread,
      threadOwner: vi.fn().mockResolvedValueOnce(undefined),
    });
    await expect(
      openedRecord(depsAborted, baseTurn(), {
        runId: "r-1",
        isNewThread: true,
        ownerId: "u-1",
        signal: AbortSignal.abort(),
      }),
    ).rejects.toBe(boom);

    // minted thread with null runId succeeds on retry and passes rootExecutionId: undefined
    const appendOk = vi.fn().mockRejectedValueOnce(boom).mockResolvedValueOnce({ id: "t-new" });
    const depsOk = makeDeps({
      append: appendOk,
      createThread,
      threadOwner: vi.fn().mockResolvedValueOnce(undefined),
    });
    const id = await openedRecord(depsOk, baseTurn({ runId: null }), {
      runId: "r-1",
      isNewThread: true,
      ownerId: "u-1",
      signal: undefined,
    });
    expect(id).toBe("t-new");
    expect(createThread).toHaveBeenCalledWith({
      workflow: "wf",
      tenantId: "acme",
      threadId: "th-1",
      ownerId: undefined,
      rootExecutionId: undefined,
    });
    expect(appendOk).toHaveBeenNthCalledWith(1, baseTurn({ runId: null }), undefined, {
      ownerId: undefined,
    });
  });

  it("parkInitialRun handles generated runId, new vs known thread, default contexts, replayOf/fork, earlier usage, and checkpoints before opening turn", async () => {
    const updateState = vi.fn(() => Promise.resolve());
    MOCKS.executionGraphOf.mockReturnValue({ updateState });
    const append = vi.fn(() => Promise.resolve({ id: "turn-1" }));
    const deps = makeDeps({ append });
    const meter = { budgetUsd: () => usd(5) };
    const opened = asFixture<PassBudgets>({ meter, records: [{ id: "b1" }] });

    // generated runId + no threadId + default contexts + no queuedTurn
    await parkInitialRun(
      { start: "go", input: { text: "hi" } },
      deps,
      { ownerId: "u-1", replayOf: "src-1" },
      opened,
    );
    expect(MOCKS.newRunId).toHaveBeenCalledWith(deps, "default", {
      ownerId: "u-1",
      replayOf: "src-1",
      threadId: undefined,
    });
    expect(MOCKS.openThread).toHaveBeenCalledWith(deps, "default", undefined, "gen-run-id");
    expect(MOCKS.executionGraphOf).toHaveBeenCalledWith(deps, { budgets: meter });
    expect(MOCKS.streamConfig).toHaveBeenCalledWith(
      deps,
      {
        threadId: "opened-thread",
        tenantId: "default",
        runId: "gen-run-id",
        input: { text: "hi" },
      },
      { ownerId: "u-1", replayOf: "src-1" },
    );
    expect(updateState).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        startedAt: "",
        history: [],
        usage: [],
        runId: "gen-run-id",
      }),
      "__start__",
    );
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "gen-run-id",
        tenantId: "default",
        threadId: "opened-thread",
        workflow: "wf",
        task: "task-text",
        replayOf: "src-1",
        workflowVersion: "1",
        startedVersion: "1",
        route: [],
      }),
      undefined,
      { ownerId: undefined },
    );

    // fork + known thread WITHOUT queuedTurn verifies replayOf uses fork.sourceExecutionId and isNewThread=false preserves ownerId
    vi.clearAllMocks();
    MOCKS.forkRunOf.mockReturnValue({ sourceExecutionId: "fork-src" });
    MOCKS.openThread.mockResolvedValue({ threadId: "req-thread" });
    await parkInitialRun(
      { start: "go", input: { text: "hi" }, threadId: "req-thread" },
      deps,
      {
        executionId: "fork-id",
        ownerId: "u-2",
        replayOf: "ignored-replay",
      },
      opened,
    );
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "fork-id",
        replayOf: "fork-src",
        route: [],
      }),
      undefined,
      { ownerId: "u-2" },
    );

    // explicit executionId + requested threadId + fork + queuedTurn with earlier usage
    vi.clearAllMocks();
    MOCKS.forkRunOf.mockReturnValue({ sourceExecutionId: "fork-src" });
    MOCKS.openThread.mockResolvedValue({ threadId: "req-thread" });
    const earlier = [{ model: "m", inputTokens: 1, outputTokens: 2, usd: usd(0.01) }];
    await parkInitialRun(
      { start: "go", input: { text: "hi" }, threadId: "req-thread" },
      deps,
      {
        executionId: "explicit-id",
        ownerId: "u-2",
        contexts: asFixture<NonNullable<Parameters<typeof parkInitialRun>[2]["contexts"]>>({
          tenant: { tenantId: "acme", weight: 1 },
          execution: {},
        }),
        queuedTurn: asFixture<NonNullable<Parameters<typeof parkInitialRun>[2]["queuedTurn"]>>({
          id: "q-9",
          earlier,
        }),
      },
      opened,
    );
    expect(MOCKS.newRunId).not.toHaveBeenCalled();
    expect(MOCKS.openThread).toHaveBeenCalledTimes(1);
    expect(MOCKS.openThread).toHaveBeenCalledWith(deps, "acme", "req-thread");
    expect(updateState).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        usage: earlier,
        runId: "explicit-id",
      }),
      "__start__",
    );
    expect(MOCKS.stampStart).toHaveBeenCalledWith(
      deps.buildStamp,
      "acme",
      "explicit-id",
      deps.lease,
    );
    expect(append).not.toHaveBeenCalled();
  });

  it("failedOnThread swallows ThreadOwnerMismatch and UnknownThread and rethrows other errors", async () => {
    const appendMismatch = vi.fn().mockRejectedValueOnce(new ExecutionError.ThreadOwnerMismatch());
    await expect(
      failedOnThread(makeDeps({ append: appendMismatch }), baseTurn(), {
        runId: "r-1",
        isNewThread: false,
        ownerId: "u-1",
      }),
    ).resolves.toBeUndefined();
    expect(appendMismatch).toHaveBeenCalledWith(baseTurn(), undefined, { ownerId: "u-1" });

    const appendUnknown = vi.fn().mockRejectedValueOnce(new ExecutionError.UnknownThread());
    await expect(
      failedOnThread(makeDeps({ append: appendUnknown }), baseTurn(), {
        runId: "r-1",
        isNewThread: false,
        ownerId: "u-1",
      }),
    ).resolves.toBeUndefined();

    const other = new Error("disk full");
    const appendOther = vi.fn().mockRejectedValueOnce(other);
    await expect(
      failedOnThread(makeDeps({ append: appendOther }), baseTurn(), {
        runId: "r-1",
        isNewThread: false,
        ownerId: "u-1",
      }),
    ).rejects.toBe(other);
  });
});
