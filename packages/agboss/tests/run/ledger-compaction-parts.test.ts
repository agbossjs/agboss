import { usd } from "../../src/units/index.js";
/**
 * #1366 (ledger-memory shard) — what both kinds of compaction share at run time, each rule on its own: a text read
 * through the PII policies with the spend of masking it recorded at once, and one summary stored with the records
 * it covers and its cost.
 */
import { describe, expect, it, vi } from "vitest";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { DetectionMode } from "../../src/pii/runtime-policy.js";
import { maskedTextOf, storedCompaction } from "../../src/run/compaction-parts.js";

const record = (costUsd: number): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller: "pii",
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});

describe("#1366: a text through the policies", () => {
  /** The policies as they are: the execution has no sensitive value. */
  function withValues<TSet>(this: TSet): TSet {
    return this;
  }

  it("without policies, or with empty ones, is the text as it is, its tokens kept, nothing spent", async () => {
    const recorded = vi.fn();
    const tokens = { a: "1" } as never;

    const none = await maskedTextOf({} as never, "t", { record: recorded, sensitive: [] }, tokens);
    const empty = await maskedTextOf(
      { pii: { workflowPolicies: { isEmpty: true, withValues } } } as never,
      "t",
      { record: recorded, sensitive: [] },
      tokens,
    );

    for (const out of [none, empty]) {
      expect(out).toEqual({ text: "t", tokens, usage: [] });
      expect(out.tokens).toBe(tokens);
    }
    expect(recorded).not.toHaveBeenCalled();
  });

  it("masks with the model, records what that cost at once, and adds the new tokens to the known", async () => {
    const mask = vi.fn(() =>
      Promise.resolve({ masked: { text: "<m>", tokens: { b: "2" } }, usage: [record(0.25)] }),
    );
    const recorded = vi.fn(() => Promise.resolve());
    const deps = { pii: { workflowPolicies: { isEmpty: false, mask, withValues } } } as never;

    const out = await maskedTextOf(deps, "secret", { record: recorded, sensitive: [] }, { a: "1" });

    expect(mask).toHaveBeenCalledWith("secret", { a: "1" }, DetectionMode.WithModel);
    expect(recorded).toHaveBeenCalledWith([record(0.25)]);
    expect(out).toEqual({ text: "<m>", tokens: { a: "1", b: "2" }, usage: [record(0.25)] });
  });
});

describe("#1366: one compaction stored", () => {
  const turn = (id: string) => ({ id }) as never;
  const depsOf = () => {
    const addSummary = vi.fn<() => Promise<object | undefined>>(() => Promise.resolve({}));
    const turnNumber = vi.fn((_t: string, _th: string, id: string) =>
      Promise.resolve(id === "a" ? 1 : 7),
    );
    return {
      deps: { config: { name: "bundle" }, turns: { addSummary, turnNumber } } as never,
      addSummary,
      turnNumber,
    };
  };
  const run = { tenantId: "tenant-1", threadId: "thread-1", rootExecutionId: "run-1" };
  const write = {
    memory: "notes",
    due: [turn("a"), turn("b"), turn("c")],
    text: "summary",
    costUsd: usd(0.5),
    summaries: 2,
    summaryQueueLength: 4,
    isQueue: true,
  };

  it("covers the thread from its first due record to the last, with the text and its cost", async () => {
    const { deps, addSummary, turnNumber } = depsOf();

    const out = await storedCompaction(deps, run, write);

    expect(addSummary).toHaveBeenCalledWith({
      tenantId: "tenant-1",
      threadId: "thread-1",
      rootExecutionId: "run-1",
      workflow: "bundle",
      memory: "notes",
      fromTurnId: "a",
      toTurnId: "c",
      firstNewTurnId: "a",
      turns: 3,
      text: "summary",
      costUsd: usd(0.5),
    });
    expect(turnNumber).toHaveBeenCalledWith("tenant-1", "thread-1", "a");
    expect(turnNumber).toHaveBeenCalledWith("tenant-1", "thread-1", "c");
    expect(out).toEqual({
      memory: "notes",
      fromTurn: 1,
      toTurn: 7,
      summaries: 2,
      summaryQueueLength: 4,
    });
  });

  it("a summary it rewrites covers the thread from its own start and its turns count too", async () => {
    const { deps, addSummary } = depsOf();

    await storedCompaction(deps, run, {
      ...write,
      current: { fromTurnId: "z", turns: 5 } as never,
    });

    expect(addSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        ...{ fromTurnId: "z", toTurnId: "c", turns: 8 },
        firstNewTurnId: "a",
      }),
    );
  });

  it("a memory that is no queue reports no queue length", async () => {
    const { deps } = depsOf();

    const out = await storedCompaction(deps, run, { ...write, isQueue: false });

    expect(out).toEqual({ memory: "notes", fromTurn: 1, toTurn: 7, summaries: 2 });
  });

  it("#1661: a summary the store refuses, its turns covered or gone by another run, is no compaction", async () => {
    const { deps, addSummary, turnNumber } = depsOf();
    addSummary.mockResolvedValue(undefined);

    expect(await storedCompaction(deps, run, write)).toBeUndefined();
    expect(turnNumber).not.toHaveBeenCalled();
  });

  it("nothing due stores nothing", async () => {
    const { deps, addSummary } = depsOf();

    expect(await storedCompaction(deps, run, { ...write, due: [] })).toBeUndefined();
    expect(addSummary).not.toHaveBeenCalled();
  });
});
