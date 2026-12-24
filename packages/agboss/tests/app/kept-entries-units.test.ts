/** #1763 — what an instance alone knows of a tree's undo is kept at every hold, and the newest word on each entry is read. */
import { describe, expect, it, vi } from "vitest";
import { keptEntries } from "../../src/app/compensation/kept-entries.js";
import { heldChildTree } from "../../src/app/remote/queued-child-failure.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { CompensationEntryStatus, type CompensationEntry } from "../../src/flow/compensation.js";
import { entriesInCheckpoint } from "../../src/flow/runtime/compensation/checkpoint-entries.js";
import { CompensationRegistry } from "../../src/flow/runtime/compensation/registry.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { emptyCheckpoint } from "../../src/langchain-adapter/index.js";
import { runConfig } from "../../src/run/paused.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";

const ROOT = "root-1";
const STATE = { tenantId: "acme", runId: ROOT, threadId: "t-1", startedVersion: "1" };
const TREE = { tenantId: "acme", rootExecutionId: ROOT };
const { Open, Closed } = CompensationEntryStatus;

const entryOf = (key: string, status: CompensationEntryStatus, sequence: number) =>
  ({ key, status, sequence, executionId: ROOT, action: `${key}-action` }) as CompensationEntry;

async function setup() {
  const saver = new SqliteCheckpointSaver(connectionTo(temporarySqlitePath()));
  const config = runConfig(ROOT, "acme");
  await saver.put(
    { configurable: { checkpoint_ns: "", ...config.configurable } },
    { ...emptyCheckpoint(), channel_values: { runId: ROOT, compensations: [] } },
    { source: "loop", step: 0, parents: {} },
  );
  const registry = new CompensationRegistry();
  const log = { error: vi.fn(), warn: vi.fn() };
  const deps = {
    compensation: { registry },
    pause: { checkpointer: saver },
    config: { version: "1" },
    build: { buildId: "b-1" },
    log,
  } as never;
  const kept = async () =>
    (await entriesInCheckpoint(saver, config, ROOT))
      .flatMap((each) => each.entries)
      .map(({ key, status }) => ({ key, status }));
  return { deps, kept, log, registry, saver };
}

describe("#1763: the entries kept for the undo a hold puts off", () => {
  it("held again at the same checkpoint: what is known since then is kept too, the newest status read", async () => {
    const { deps, kept, registry } = await setup();
    registry.write(TREE, [entryOf("book", Open, 1)]);
    await keptEntries(deps, STATE);
    registry.write(TREE, [entryOf("book", Closed, 1), entryOf("pay", Open, 2)]);
    await keptEntries(deps, STATE);
    expect(await kept()).toEqual([
      { key: "book", status: Closed },
      { key: "pay", status: Open },
    ]);
  });

  it("nothing new since the last hold: nothing is written", async () => {
    const { deps, registry, saver } = await setup();
    registry.write(TREE, [entryOf("book", Open, 1)]);
    await keptEntries(deps, STATE);
    const writes = vi.spyOn(saver, "putWrites");
    await keptEntries(deps, STATE);
    expect(writes).not.toHaveBeenCalled();
  });

  it("the lease lost: nothing is written, and only the actions still open are named", async () => {
    const { deps, kept, log, registry } = await setup();
    registry.write(TREE, [entryOf("book", Closed, 1), entryOf("pay", Open, 2)]);
    await keptEntries(deps, STATE, { renewNow: () => Promise.reject(new Error("lost")) });
    expect(await kept()).toEqual([]);
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      "execution.undo-not-kept",
      expect.stringContaining("check pay-action by hand"),
      { executionId: ROOT, tenantId: "acme" },
    );
  });
});

describe("#1763: a worker whose child met a hold", () => {
  it.each([
    ["the child still runs: the tree is held", false],
    ["its tree was cancelled: the tree's own undo raises the hold", true],
  ])("keeps what it knows first; %s", async (_, isAborted) => {
    const { deps, kept, registry } = await setup();
    registry.write(TREE, [entryOf("book", Open, 1)]);
    const keptAtHold = vi.fn();
    const raiseFrameworkHold = vi.fn(async () => {
      keptAtHold(await kept());
      return { reason: "checkpoint-unreadable" };
    });
    const parts = { registry: { rootOf: () => ({ deps }) }, leases: { raiseFrameworkHold } };
    const claimed = {
      row: { rootWorkflow: "root", tenantId: "acme", rootExecutionId: ROOT },
      run: { threadId: "t-1" },
    };
    const isHeld = await heldChildTree(
      parts as never,
      { renewNow: () => Promise.resolve() },
      new CheckpointUnsealError({ reason: UnsealReason.KeyLost }),
      isAborted ? AbortSignal.abort() : new AbortController().signal,
      claimed as never,
    );
    const book = [{ key: "book", status: Open }];
    expect(isHeld).toBe(!isAborted);
    expect(await kept()).toEqual(book);
    expect(keptAtHold.mock.calls).toEqual(isAborted ? [] : [[book]]);
  });
});
