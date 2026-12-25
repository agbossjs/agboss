import { describe, expect, it } from "vitest";
import { memoryLine } from "../../src/cli/approve.js";
import { costSummary, costTotal, costTrace } from "../../src/cli/finops.js";
// the framework's cost report, built the way a run builds it
import { CostReport, CostSource, recordToolCost } from "../../../agboss/src/finops/usage.js";
import { usageRecord } from "../../../agboss/tests/helpers.js";

describe("CLI cost output", () => {
  const report = CostReport.fromUsage([
    usageRecord("router:main", 0.00005),
    usageRecord("researcher", 0.003378),
    recordToolCost("exchange_rate", 0.001),
  ]);

  it("lists non-zero categories only", () => {
    expect(costSummary(report)).toBe("agents $0.003378 · routing $0.000050 · tools $0.001000");
    expect(costSummary(CostReport.fromUsage([]))).toBe("no paid calls");
  });

  it("ends with an explicit total", () => {
    expect(costTotal(report)).toBe("total $0.004428 (3 calls)");
  });

  it("#853 AC3: says how many calls are of unknown cost, next to the known total", () => {
    const unknown = { ...usageRecord("agent:writer-agent", 0), costSource: CostSource.Unknown };
    const lost = { ...unknown, model: "unknown" };
    const withLost = CostReport.fromUsage([...[lost], usageRecord("researcher", 0.003378)]);

    expect(costTotal(withLost)).toBe("total $0.003378 (1 calls, 1 of unknown cost)");
    expect(costTrace(withLost)[0]).toMatch(/unknown: a lost pass \(#853\)$/);
    expect(costTrace(CostReport.fromUsage([unknown]))[0]).toMatch(
      /unknown: still under way when its step ended \(#1872\)$/,
    );
  });

  it("says how each call was priced", () => {
    const api = CostReport.fromUsage([
      { ...usageRecord("router:main", 0.00002), costSource: CostSource.Api },
    ]);

    expect(costTrace(api)[0]).toMatch(/api-priced$/);

    const estimated = CostReport.fromUsage([
      { ...usageRecord("router:main", 0.00002), costSource: CostSource.Estimated },
    ]);
    expect(costTrace(estimated)[0]).toMatch(/estimated: \d+ in \/ \d+ out$/);
  });

  it("prints one line per call in order", () => {
    const lines = costTrace(report);

    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^ 1\. router:main\s+\S+\s+\$0\.000050\s+\d+ in \/ \d+ out$/);
    expect(lines[2]).toMatch(
      /^ 3\. tool:exchange_rate\s+exchange_rate\s+\$0\.001000\s+tool-reported$/,
    );
  });

  it("AC2 (#77): says when a turn compacted the conversation", () => {
    const compacted = [
      {
        memory: "conversation-memory",
        fromTurn: 1,
        toTurn: 5,
        summaries: 1,
        summaryQueueLength: 10,
      },
    ];
    expect(memoryLine({ compacted })).toBe("memory: conversation-memory turns 1–5 → summary 1/10");
    expect(memoryLine({})).toBeUndefined();
  });
});
