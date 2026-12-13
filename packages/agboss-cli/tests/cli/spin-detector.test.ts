/**
 * #1525 AC2 — the tool-spin detector of the CLI: the same call three times in one agent visit (back to back or
 * ping-ponging with other calls), or one tool failing four times in a row, is flagged `agent.tool-spin` at $0 by
 * `agboss eval mine-traces`, `agboss eval score-traces` and a failed case of `agboss eval run` — whether or not the
 * agent declared `loopPolicy` — with a line that names `loopPolicy`, and never the arguments' text.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  ComponentKind,
  ExecutionHistoryStatus,
  ToolCallStatus,
  type ExecutionHistoryRecord,
  type ToolCallRecord,
} from "@agboss/core";
import { openExecutionHistory } from "@agboss/core/internal";
import { CostReport } from "../../../agboss/src/finops/usage.js";
import { toolCallOf } from "../../../agboss/tests/eval/fixtures/history-records.js";
import { ScoreTracesApplication } from "../fixtures/cli/score-traces/score.application.js";
import {
  argsDigestOf,
  CONSECUTIVE_ERRORS_THRESHOLD,
  detectToolSpins,
  IDENTICAL_CALLS_THRESHOLD,
  TOOL_SPIN_CODE,
  TOOL_SPIN_HINT,
} from "../../src/eval/spin-detector.js";
import { agboss, envelope } from "./agboss.js";

const CWD = mkdtempSync(join(tmpdir(), "agboss-spin-"));
const SECRET = "card 4242-4242-4242-4242 of alice@example.com";
const SINCE = ["--since", "2026-10-01"] as const;

afterAll(() => {
  rmSync(CWD, { recursive: true, force: true });
});

/** A call of `tool` in a visit of an agent (`desk-agent`'s first by default). */
const callOf = (
  tool: string,
  input: unknown,
  status: ToolCallStatus = ToolCallStatus.Succeeded,
  visit: { readonly nodeId?: string; readonly visitNumber?: number } = {},
): ToolCallRecord => {
  const call = toolCallOf(tool, input, status);
  return { ...call, step: { ...call.step, ...visit } };
};

const spin = (tool: string, pattern: string, count: number, agent = "desk-agent") => ({
  code: TOOL_SPIN_CODE,
  agent,
  tool,
  pattern,
  count,
  hint: TOOL_SPIN_HINT,
});

describe("AC2: detectToolSpins reads one visit's calls by tool, argument digest and outcome", () => {
  it("AC2: A A A is identical-calls, with the thresholds 3 and 4", () => {
    const a = callOf("search-tool", { q: "x" });

    expect([IDENTICAL_CALLS_THRESHOLD, CONSECUTIVE_ERRORS_THRESHOLD]).toEqual([3, 4]);
    expect(detectToolSpins([a, a, a])).toEqual([spin("search-tool", "identical-calls", 3)]);
  });

  it("AC2: A(x) B(y) A(x) B(y) A(x) is ping-pong on A; B twice is no spin", () => {
    const a = callOf("search-tool", { q: "x" });
    const b = callOf("lookup-tool", { id: "y" });

    expect(detectToolSpins([a, b, a, b, a])).toEqual([spin("search-tool", "ping-pong", 3)]);
  });

  it("AC2: the digest ignores key order — {a:1,b:2} and {b:2,a:1} are one call — and never holds the text", () => {
    const calls = [
      callOf("search-tool", { a: 1, b: { c: [1, 2], d: SECRET } }),
      callOf("search-tool", { b: { d: SECRET, c: [1, 2] }, a: 1 }),
      callOf("search-tool", { b: { c: [1, 2], d: SECRET }, a: 1 }),
    ];

    expect(detectToolSpins(calls)).toEqual([spin("search-tool", "identical-calls", 3)]);
    expect(argsDigestOf({ a: 1, b: 2 })).toBe(argsDigestOf({ b: 2, a: 1 }));
    expect(argsDigestOf({ a: 1 })).not.toBe(argsDigestOf({ a: "1" }));
    expect(argsDigestOf({ q: SECRET })).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("AC2: four failures of one tool in a row with changing arguments are consecutive-errors", () => {
    const statuses = [
      ToolCallStatus.Failed,
      ToolCallStatus.Refused,
      ToolCallStatus.InvalidArguments,
      ToolCallStatus.TimedOut,
      ToolCallStatus.Declined,
    ];
    const calls = statuses.map((status, n) => callOf("refund-tool", { n }, status));

    expect(detectToolSpins(calls)).toEqual([spin("refund-tool", "consecutive-errors", 5)]);
  });

  it("AC2: a success of the tool ends the streak, another tool's call does not, an interceptor's reply counts neither way", () => {
    const failed = (n: number) => callOf("refund-tool", { n }, ToolCallStatus.Failed);
    const ok = callOf("refund-tool", { n: 0 });
    const other = callOf("lookup-tool", { id: "y" });
    const replied = callOf("refund-tool", { n: 9 }, ToolCallStatus.Replied);

    expect(detectToolSpins([failed(1), failed(2), failed(3), ok, failed(4), failed(5)])).toEqual(
      [],
    );
    expect(detectToolSpins([failed(1), other, failed(2), replied, failed(3), failed(4)])).toEqual([
      spin("refund-tool", "consecutive-errors", 4),
    ]);
  });

  it("AC2: below the thresholds nothing is found", () => {
    const a = callOf("search-tool", { q: "x" });
    const failed = (n: number) => callOf("refund-tool", { n }, ToolCallStatus.UnknownTool);

    expect(detectToolSpins([])).toEqual([]);
    expect(detectToolSpins([a, a])).toEqual([]);
    expect(detectToolSpins([failed(1), failed(2), failed(3)])).toEqual([]);
  });

  it("AC2: two visits are never mixed, and each visit's findings come in its order", () => {
    const first = callOf("search-tool", { q: "x" }, ToolCallStatus.Succeeded, { visitNumber: 1 });
    const second = callOf("search-tool", { q: "x" }, ToolCallStatus.Succeeded, { visitNumber: 2 });
    const critic = callOf("search-tool", { q: "x" }, ToolCallStatus.Succeeded, {
      nodeId: "critic-agent",
    });

    expect(detectToolSpins([first, first, second, second])).toEqual([]);
    expect(detectToolSpins([critic, first, critic, first, critic, first])).toEqual([
      // another visit's calls between are not "other calls" of this visit: back to back within it
      spin("search-tool", "identical-calls", 3, "critic-agent"),
      spin("search-tool", "identical-calls", 3),
    ]);
  });
});

/** A kept execution of the refunds desk that score-traces' fixture scores, started at `startedAt`. */
const recordOf = (
  executionId: string,
  startedAt: string,
  toolCalls: readonly ToolCallRecord[],
): ExecutionHistoryRecord => ({
  path: ["desk-workflow-start", "desk-agent", "desk-workflow-finish"],
  scope: [],
  outdatedValues: [],
  spend: CostReport.fromUsage([]),
  children: [],
  pauses: [],
  compensations: [],
  toolCalls,
  retrievals: [],
  steps: [],
  feedback: [],
  anomalies: [],
  executionId,
  rootExecutionId: executionId,
  threadId: `thread-${executionId}`,
  tenantId: "acme",
  application: { name: "score-traces-application", version: "1.0.0", instanceId: "i-1" },
  workflow: {
    name: "eval-desk-workflow",
    version: "1.0.0",
    startedVersion: "1.0.0",
    configHash: "c",
  },
  status: ExecutionHistoryStatus.Finished,
  startedAt,
  endedAt: startedAt,
  start: {
    name: "desk-workflow-start",
    kind: ComponentKind.WorkflowStart,
    promptHash: undefined,
    schemaHash: undefined,
  },
  input: { text: "Refund order 7" },
  finish: {
    name: "desk-workflow-finish",
    kind: ComponentKind.WorkflowFinish,
    promptHash: undefined,
    schemaHash: undefined,
  },
  output: { text: "Refunded." },
  contexts: { tenant: { tenantId: "acme", plan: "pro" }, execution: { userId: "u-1" } },
});

const SEARCH = callOf("search-tool", { query: SECRET });
const SPINNING = recordOf("m1", "2026-10-16T09:00:00.000Z", [SEARCH, SEARCH, SEARCH, SEARCH]);
const CALM = recordOf("m2", "2026-10-17T09:00:00.000Z", [SEARCH]);

interface SpinResult {
  readonly spinDetected: boolean;
  readonly findings: readonly Record<string, unknown>[];
}

describe("AC2: flags identical and ping-pong spins in mine-traces & eval JSON", () => {
  it("AC2: mine-traces --records flags an unconfigured agent that repeated a tool 4 times, structure only", async () => {
    const lines = [SPINNING, CALM].map((record) => JSON.stringify(record)).join("\n");
    writeFileSync(join(CWD, "spin.jsonl"), `${lines}\n`);

    const json = await agboss(
      ["eval", "mine-traces", "--records", "spin.jsonl", ...SINCE, "--json"],
      CWD,
    );
    const text = await agboss(["eval", "mine-traces", "--records", "spin.jsonl", ...SINCE], CWD);

    expect(json.code).toBe(0);
    const { result } = envelope(json) as { result: SpinResult & { records: number } };
    expect(result.records).toBe(2);
    expect(result.spinDetected).toBe(true);
    expect(result.findings).toEqual([
      {
        ...spin("search-tool", "identical-calls", 4),
        executionId: "m1",
        workflow: "eval-desk-workflow",
      },
    ]);
    expect(text.stdout).toContain(
      "tool spin: desk-agent called search-tool 4x with identical arguments (identical-calls) in m1 — declare executionLimits.loopPolicy on the @Agent",
    );
    for (const call of [json, text]) {
      expect(`${call.stdout}${call.stderr}`).not.toContain("4242");
      expect(`${call.stdout}${call.stderr}`).not.toContain("alice@example.com");
    }
  });

  it("AC2: mine-traces says spinDetected false with no findings when nothing spun", async () => {
    writeFileSync(join(CWD, "calm.jsonl"), `${JSON.stringify(CALM)}\n`);

    const call = await agboss(
      ["eval", "mine-traces", "--records", "calm.jsonl", ...SINCE, "--json"],
      CWD,
    );

    expect(call.code).toBe(0);
    expect((envelope(call) as { result: SpinResult }).result).toMatchObject({
      spinDetected: false,
      findings: [],
    });
    expect(call.stdout).not.toContain("tool spin");
  });

  it("AC2: score-traces flags the spin of a scored execution and, with --mark-anomalies, marks it agent.tool-spin once", async () => {
    const env = {
      AGBOSS_SQLITE_TEST_PATH: join(CWD, "score.db"),
      AGBOSS_SQLITE_TEST_IDEMPOTENCY: "spin-detector-test-idempotency-secret-0123456789",
    };
    const opened = await openExecutionHistory(ScoreTracesApplication, { processEnv: env });
    await opened.history.save(SPINNING);
    await opened.history.save(CALM);
    await opened.close();
    const score = [
      "eval",
      "score-traces",
      "--application",
      new URL("../fixtures/cli/score-traces/score.application.ts", import.meta.url).pathname,
      "--suite",
      "desk-eval-suite",
      "--tenant",
      "acme",
      ...SINCE,
    ];

    const plain = await agboss([...score, "--json"], CWD, env);
    const marking = await agboss([...score, "--mark-anomalies"], CWD, env);
    await agboss([...score, "--mark-anomalies", "--json"], CWD, env);

    expect(plain.code).toBe(0);
    expect((envelope(plain) as { result: unknown }).result).toMatchObject({
      spinDetected: true,
      findings: [{ ...spin("search-tool", "identical-calls", 4), executionId: "m1" }],
      spinExecutions: 1,
      spinMarked: 0,
    });
    expect(marking.stdout).toContain("tool spin: desk-agent called search-tool 4x");
    expect(marking.stdout).toContain("1 executions marked as anomalies: agent.tool-spin");
    expect(`${plain.stdout}${marking.stdout}`).not.toContain("4242");
    const reopened = await openExecutionHistory(ScoreTracesApplication, { processEnv: env });
    const codes = async (id: string) =>
      (await reopened.history.findByTenantIdAndExecutionId("acme", id))?.anomalies.map(
        (mark) => mark.code,
      );
    expect(await codes("m1")).toContain(TOOL_SPIN_CODE);
    expect((await codes("m1"))?.filter((code) => code === TOOL_SPIN_CODE)).toHaveLength(1);
    expect(await codes("m2")).not.toContain(TOOL_SPIN_CODE);
    await reopened.close();
  });

  it("AC2: a failed eval run case whose trace spun prints the finding and puts it in the JSON result", async () => {
    const application = new URL("../fixtures/cli/spin/spin.application.ts", import.meta.url)
      .pathname;

    const call = await agboss(["eval", "run", "--application", application, "--json"], CWD);
    const text = await agboss(["eval", "run", "--application", application], CWD);

    const { result } = envelope(call) as {
      result: SpinResult & { cases: readonly { runResults: readonly { executionId: string }[] }[] };
    };
    const executionId = result.cases[0]?.runResults[0]?.executionId;
    expect(result.spinDetected).toBe(true);
    expect(result.findings).toEqual([
      {
        ...spin("lookup-tool", "identical-calls", 3, "spin-agent"),
        executionId,
        suite: "spin-eval-suite",
        case: "looks-order-8-up",
        run: 1,
      },
    ]);
    expect(text.stdout).toContain(
      "tool spin: spin-agent called lookup-tool 3x with identical arguments (identical-calls)",
    );
    expect(text.stdout).toContain("declare executionLimits.loopPolicy on the @Agent");
  });
});
