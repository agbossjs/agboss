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
import { PiiKind } from "../../src/index.js";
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
    budgetLeftUsd: usd(10),
    budgetLeftTokens: undefined,
    callbacks: [],
    tokens: {},
    inFrame: (work) => work(),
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
        addSummary: vi.fn(() => Promise.resolve()),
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

describe("spec answer r2: a key of a turn's value", () => {
  it("that holds a value of a policy refuses the compaction before compact() is called, and names the policy only", async () => {
    const compact = vi.fn();
    const policy = runtimePolicyOf({
      meta: { name: "contact-pii-policy", rules: [PiiKind.Email.mask()], deps: [] },
      instance: {},
      key: "k",
    });
    const deps = {
      pii: { workflowPolicies: new PiiPolicySet([policy], "k") },
      graph: { dtos: new Map() },
      turns: { latestSummaries: () => Promise.resolve([]) },
      config: { name: "bundle" },
      container: { get: () => ({ compact }) },
    };
    const keyed = {
      ...turn("a"),
      task: `start begin: ${JSON.stringify({ by: { "alice@example.com": 1 } })}`,
    };
    const compaction = { name: "graph", strategy: CUSTOM_COMPACTION, type: Object };

    const failure: unknown = await compactWithHandler(
      deps as never,
      compaction as never,
      run().base,
      [keyed],
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      refusal: expect.stringContaining("contact-pii-policy") as unknown,
    });
    expect(`${String(failure)} ${JSON.stringify(failure)}`).not.toContain("alice");
    expect(compact).not.toHaveBeenCalled();
  });
});
