import { usd } from "../../src/units/index.js";
/**
 * #1366: what masking a custom compaction's input cost — every paid detection of its summaries and
 * turns is in the usage the compaction hands back, so the budget left for the next compaction and the
 * run's spend see it.
 */
import { describe, expect, it, vi } from "vitest";
import type { CompactionInput } from "../../src/memory/memory.decorator.js";
import { CUSTOM_COMPACTION } from "../../src/memory/memory.decorator.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import type { CompactionRun } from "../../src/run/compaction.js";
import { PiiKind, type PiiRule } from "../../src/index.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { compactWithHandler } from "../../src/run/custom-compaction.js";
import type { Turn } from "../../src/turns/index.js";

const record = (costUsd: number, caller: string): UsageRecord => ({
  provider: "test-provider",
  ...ZERO_USAGE,
  caller,
  model: "m",
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
});

const turn = (id: string): Turn =>
  ({
    id,
    task: `start begin: ${JSON.stringify({ note: id })}`,
    replyWith: `finish end: ${JSON.stringify({ text: "ok" })}`,
    status: "answered",
  }) as never;

/** Policies whose every search costs a record named after the text it read. */
const costing = (searches: string[]) => ({
  isEmpty: false,
  withValues() {
    return this;
  },
  maskCacheKeyOf: (text: string) => text,
  previousMaskCacheKeyOf: () => undefined,
  findInKey: (key: string) => {
    searches.push(`key ${key}`);
    return Promise.resolve({ findings: [], usage: [record(0.125, `detect-key:${key}`)] });
  },
  refusalError: () => Promise.resolve(undefined),
  mask: (text: string) => {
    searches.push(text);
    return Promise.resolve({
      masked: { text, blocked: [], tokens: {} },
      usage: [record(0.125, `detect:${text}`)],
    });
  },
});

function run() {
  const recorded: UsageRecord[] = [];
  const base: CompactionRun = {
    tenantId: "t",
    threadId: "th",
    rootExecutionId: "run-1",
    budgetLeftUsd: usd(10),
    budgetLeftTokens: undefined,
    callbacks: [],
    tokens: {},
    inFrame: (work) => work(),
    sensitive: [],
    record: (records) => {
      recorded.push(...records);
      return Promise.resolve();
    },
  };
  return { base, recorded };
}

describe("#1366: the usage of a custom compaction's masking", () => {
  it("every text of the summaries and the turns is searched, and each search's usage is handed back", async () => {
    const searches: string[] = [];
    const given: CompactionInput[] = [];
    const deps = {
      pii: { workflowPolicies: costing(searches) },
      graph: { dtos: new Map() },
      turns: {
        latestSummaries: () => Promise.resolve([{ text: JSON.stringify(["old summary"]) }]),
        addSummary: vi.fn(() => Promise.resolve({})),
        turnNumber: () => Promise.resolve(1),
      },
      config: { name: "bundle" },
      container: {
        get: () => ({
          compact: (input: CompactionInput) => {
            given.push(input);
            return ["new summary"];
          },
        }),
      },
    };
    const { base, recorded } = run();
    const compaction = { name: "graph", strategy: CUSTOM_COMPACTION, type: Object };

    const outcome = await compactWithHandler(deps as never, compaction as never, base, [turn("a")]);

    expect(searches).toEqual(["key note", "old summary", "a", "ok"]);
    expect(outcome.usage.map((each) => each.caller)).toEqual([
      "detect-key:note",
      "detect:old summary",
      "detect:a",
      "detect:ok",
    ]);
    // the same usage reached the ledger as it was made
    expect(recorded).toEqual(outcome.usage);
    expect(given).toHaveLength(1);
  });
});

describe("spec answer r3: a key of a turn's value that holds a value", () => {
  const keyed = {
    ...turn("a"),
    task: `start begin: ${JSON.stringify({ by: { "alice@example.com": 1 } })}`,
  };

  function compacting(rule: PiiRule) {
    const compact = vi.fn((input: CompactionInput) => [JSON.stringify(input.turnsToCompact)]);
    const addSummary = vi.fn((_summary: unknown) => Promise.resolve({}));
    const policy = runtimePolicyOf({
      meta: { name: "contact-pii-policy", rules: [rule], deps: [] },
      instance: {},
      key: "k",
    });
    const deps = {
      pii: { workflowPolicies: new PiiPolicySet([policy], "k") },
      graph: { dtos: new Map() },
      turns: {
        latestSummaries: () => Promise.resolve([]),
        addSummary,
        turnNumber: () => Promise.resolve(1),
      },
      config: { name: "bundle" },
      container: { get: () => ({ compact }) },
    };
    const compaction = { name: "graph", strategy: CUSTOM_COMPACTION, type: Object };
    const done = (tenantId = "t") =>
      compactWithHandler(deps as never, compaction as never, { ...run().base, tenantId }, [
        keyed as Turn,
      ]);
    return { compact, addSummary, done };
  }

  it("is given to compact() as its surrogate, the same each time, the stored turn as it was", async () => {
    const seen: unknown[] = [];
    for (const _time of [1, 2]) {
      const { compact, done } = compacting(PiiKind.Email.mask());
      await done();
      seen.push(compact.mock.calls[0]?.[0].turnsToCompact[0]?.input);
    }
    expect(JSON.stringify(seen[0])).toMatch(/^\{"by":\{"<email>#[0-9a-f]{8}":1\}\}$/);
    expect(seen[1]).toEqual(seen[0]);
    expect(keyed.task).toContain("alice@example.com");
  });

  it("is another surrogate at another tenant", async () => {
    const seen = new Set<string>();
    for (const tenantId of ["acme", "globex", "acme"]) {
      const { compact, done } = compacting(PiiKind.Email.mask());
      await done(tenantId);
      seen.add(JSON.stringify(compact.mock.calls[0]?.[0].turnsToCompact[0]?.input));
    }
    expect(seen.size).toBe(2);
  });

  it("is told back in the summary kept when the rule tokenizes, as a value is", async () => {
    const { compact, addSummary, done } = compacting(PiiKind.Email.tokenize());
    await done();
    expect(JSON.stringify(compact.mock.calls)).not.toContain("alice");
    expect(JSON.stringify(addSummary.mock.calls)).toContain("alice@example.com");
  });

  it("refuses the compaction under a block rule before compact() is called, and names the policy only", async () => {
    const { compact, done } = compacting(PiiKind.Email.block());
    const failure: unknown = await done().catch((error: unknown) => error);
    expect(failure).toMatchObject({
      refusal: expect.stringContaining("contact-pii-policy") as unknown,
    });
    expect(`${String(failure)} ${JSON.stringify(failure)}`).not.toContain("alice");
    expect(compact).not.toHaveBeenCalled();
  });
});
