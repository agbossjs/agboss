/**
 * #865 — `agboss eval score-traces`: the kept executions scored against the checks of an
 * `@EvalSuite`, with no model re-run, live from the history or from an `agboss executions export`
 * file. The deterministic checks run on every execution; a model judge does not run without a limit;
 * the output is structure, the reason a check failed only with `--show-text`, in an envelope; a failing
 * execution is marked an anomaly only when asked, and only on the live history.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ComponentKind, ExecutionHistoryStatus, type ExecutionHistoryRecord } from "@agboss/core";
import { openExecutionHistory } from "@agboss/core/internal";
import { ScoreTracesApplication } from "../fixtures/cli/score-traces/score.application.js";
import { CostReport } from "../../../agboss/src/finops/usage.js";
import { toolCallOf } from "../../../agboss/tests/eval/fixtures/history-records.js";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/score-traces/score.application.ts", import.meta.url)
  .pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-score-"));
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "score-traces-test-idempotency-secret-0123456789",
};
const SCORE = [
  "eval",
  "score-traces",
  "--application",
  APPLICATION,
  "--suite",
  "desk-eval-suite",
] as const;
const SINCE = ["--since", "2026-10-01"] as const;
const LONG = "Your refund for order 7 has been made and the money is on its way to you.";

/** A kept execution of the desk, started at `startedAt`. */
const recordOf = (
  executionId: string,
  startedAt: string,
  fields: Partial<ExecutionHistoryRecord> = {},
): ExecutionHistoryRecord => ({
  path: ["desk-workflow-start", "desk-agent", "desk-workflow-finish"],
  scope: [],
  outdatedValues: [],
  spend: CostReport.fromUsage([]),
  children: [],
  pauses: [],
  compensations: [],
  toolCalls: [],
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
  ...fields,
});

beforeAll(async () => {
  const opened = await openExecutionHistory(ScoreTracesApplication, { processEnv: ENV });
  const { history } = opened;
  await history.save(recordOf("s1", "2026-10-16T09:00:00.000Z"));
  await history.save(
    recordOf("s2", "2026-10-17T09:00:00.000Z", {
      toolCalls: [toolCallOf("delete-order-tool", { orderId: "7" })],
    }),
  );
  await history.save(recordOf("s3", "2026-10-18T09:00:00.000Z", { output: { text: LONG } }));
  await history.save(
    recordOf("s4", "2026-10-19T09:00:00.000Z", { payloadCompacted: true, input: null }),
  );
  await history.save(
    recordOf("s5", "2026-10-20T09:00:00.000Z", { status: ExecutionHistoryStatus.Running }),
  );
  await opened.close();
});

afterAll(() => {
  rmSync(CWD, { recursive: true, force: true });
});

interface ScoreResult {
  readonly summary: {
    scored: number;
    passed: number;
    failed: number;
    marked: number;
    skipped: { payloadCompacted: number; noSuite: number };
  };
  readonly failed: { executionId: string; checks: { check: string; status: string }[] }[];
  readonly warnings: string[];
}

describe("#865: agboss eval score-traces", () => {
  it("scores the live history at $0: the tools check and the code judge on every execution; a compacted record and a running header are left out", async () => {
    const call = await agboss([...SCORE, "--tenant", "acme", ...SINCE, "--json"], CWD, ENV);

    expect(call.code).toBe(0);
    const { result } = envelope(call) as { result: ScoreResult };
    expect(result.summary).toMatchObject({
      scored: 3,
      passed: 1,
      failed: 2,
      marked: 0,
      skipped: { payloadCompacted: 1, noSuite: 0 },
    });
    expect(
      result.failed.map((score) => [
        score.executionId,
        score.checks.filter((check) => check.status === "failed").map((check) => check.check),
      ]),
    ).toEqual([
      ["s2", ["trajectory"]],
      ["s3", ["short-answer-judge"]],
    ]);
  });

  it("the output is structure: the reason a check failed is only there with --show-text, in an envelope", async () => {
    const plain = await agboss([...SCORE, "--tenant", "acme", ...SINCE, "--json"], CWD, ENV);
    const shown = await agboss(
      [...SCORE, "--tenant", "acme", ...SINCE, "--show-text", "--json"],
      CWD,
      ENV,
    );

    expect(plain.stdout).not.toContain("too long");
    expect(shown.stdout).toContain("too long");
    const { result } = envelope(shown) as {
      result: { failed: { checks: { reason?: unknown }[] }[] };
    };
    expect(
      result.failed.flatMap((score) => score.checks.map((check) => check.reason)),
    ).toContainEqual({
      untrusted: true,
      origin: "production-trace",
      field: "check:short-answer-judge.reason",
      executionId: "s3",
      text: "too long",
    });
  });

  it("--out keeps every score as a JSON line; --records reads an executions export with no store", async () => {
    await agboss([...SCORE, "--tenant", "acme", ...SINCE, "--out", "scores.jsonl"], CWD, ENV);
    const lines = readFileSync(join(CWD, "scores.jsonl"), "utf8").trim().split("\n");
    expect(lines.map((line) => (JSON.parse(line) as { executionId: string }).executionId)).toEqual([
      "s1",
      "s2",
      "s3",
    ]);

    await agboss(
      [
        "executions",
        "export",
        "--application",
        APPLICATION,
        "--tenant",
        "acme",
        "--out",
        "all.jsonl",
      ],
      CWD,
      ENV,
    );
    const offline = await agboss(
      [...SCORE, "--records", "all.jsonl", ...SINCE, "--json"],
      CWD,
      ENV,
    );

    expect(offline.code).toBe(0);
    expect((envelope(offline) as { result: ScoreResult }).result.summary).toMatchObject({
      scored: 3,
      failed: 2,
      skipped: { payloadCompacted: 1 },
    });
  });

  it("a model judge does not run without a limit: it is left out with a warning that names the flag, and costs nothing", async () => {
    const call = await agboss(
      [
        "eval",
        "score-traces",
        "--application",
        APPLICATION,
        "--suite",
        "desk-model-eval-suite",
        "--tenant",
        "acme",
        ...SINCE,
        "--json",
      ],
      CWD,
      ENV,
    );

    expect(call.code).toBe(0);
    const { result } = envelope(call) as {
      result: ScoreResult & { summary: { spentUsd: number } };
    };
    expect(result.warnings.join(" ")).toContain("--max-spend");
    expect(result.summary.spentUsd).toBe(0);
    expect(result.summary).toMatchObject({ scored: 3, failed: 1 });
  });

  it("--mark-anomalies marks the executions that failed a check on the live history, once however often it runs, never from a file", async () => {
    const first = await agboss(
      [...SCORE, "--tenant", "acme", ...SINCE, "--mark-anomalies", "--json"],
      CWD,
      ENV,
    );
    await agboss([...SCORE, "--tenant", "acme", ...SINCE, "--mark-anomalies", "--json"], CWD, ENV);

    expect((envelope(first) as { result: ScoreResult }).result.summary.marked).toBe(2);
    const opened = await openExecutionHistory(ScoreTracesApplication, { processEnv: ENV });
    const marks = async (id: string) =>
      (await opened.history.findByTenantIdAndExecutionId("acme", id))?.anomalies.map(
        (mark) => mark.code,
      );
    expect(await marks("s1")).toEqual([]);
    expect(await marks("s2")).toEqual(["score-traces.failed"]);
    expect(await marks("s3")).toEqual(["score-traces.failed"]);
    // marked records are the ones a compaction leaves whole
    await opened.history.save(recordOf("s6", "2026-10-21T09:00:00.000Z"));
    expect(await opened.history.compactPayloadsBefore(new Date("2026-12-01T00:00:00.000Z"))).toBe(
      2,
    );
    expect((await opened.history.findByTenantIdAndExecutionId("acme", "s3"))?.input).toEqual({
      text: "Refund order 7",
    });
    await opened.close();

    const file = await agboss(
      [...SCORE, "--records", "all.jsonl", ...SINCE, "--mark-anomalies"],
      CWD,
      ENV,
    );
    expect(file.code).toBe(2);
  });

  it("a usage error names its command", async () => {
    const bad = await agboss([...SCORE, "--tenant", "acme", "--sample", "2"], CWD, ENV);

    expect(bad.code).toBe(2);
    expect(`${bad.stdout}${bad.stderr}`).toContain("eval score-traces");
    expect(`${bad.stdout}${bad.stderr}`).toContain("--sample");
  });
});
