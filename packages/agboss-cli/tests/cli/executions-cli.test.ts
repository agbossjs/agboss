/**
 * #1624 AC3: `agboss executions <list|get|audit|outbound|pending-outbound|feedback|export|stats>` — compact headers
 * unless `--full`, `get --output` writing a large trace to a file, the audit log, the outbound calls and the feedback
 * as `App` gives them, `records.not-kept` and `records.not-found` as exit 3, and `export` and `stats` as they were.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ComponentKind, ExecutionHistoryStatus, type ExecutionHistoryRecord } from "@agboss/core";
import { openExecutionHistory, openStoragesForReading } from "@agboss/core/internal";
import { SqliteHistoryApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/history.application.js";
import { CostReport } from "../../../agboss/src/finops/usage.js";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/history.application.ts",
  import.meta.url,
).pathname;
const KEPT_CALLS = new URL("../fixtures/cli/kept-calls.application.ts", import.meta.url).pathname;
const NOT_KEPT = new URL("../fixtures/cli/health/health.application.ts", import.meta.url).pathname;

const CWD = mkdtempSync(join(tmpdir(), "agboss-1624-executions-"));
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "executions-test-idempotency-secret-0123456789",
};
const BASE = ["--application", APPLICATION] as const;

type Json = Record<string, unknown> & {
  result?: Record<string, unknown> & { items?: Record<string, unknown>[] };
};

/** A kept record of the desk: a step, a message-sized payload and a tree summary, so `--full` has something compact leaves out. */
const recordOf = (
  executionId: string,
  tenantId: string,
  startedAt: string,
  extra: Partial<ExecutionHistoryRecord> = {},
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
  tenantId,
  application: { name: "sqlite-history-application", version: "1.0.0", instanceId: "i-1" },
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
  finish: {
    name: "desk-workflow-finish",
    kind: ComponentKind.WorkflowFinish,
    promptHash: undefined,
    schemaHash: undefined,
  },
  input: { text: "Refund order 7 for <email>" },
  output: { text: "Refunded" },
  contexts: { tenant: { tenantId, plan: "pro" }, execution: { userId: "u-1" } },
  treeSummary: {
    totalUsd: 0.25,
    outputTokens: 10,
    totalTokens: 30,
    activeDurationMs: 1_500,
    wallDurationMs: 2_000,
    pauseWaitMs: 0,
  },
  ...extra,
});

beforeAll(async () => {
  const opened = await openExecutionHistory(SqliteHistoryApplication, { processEnv: ENV });
  await opened.history.save(
    recordOf("e1", "acme", "2026-10-16T09:00:00.000Z", {
      anomalies: [{ code: "agent.tool-spin", markedAt: "2026-10-16T10:00:00.000Z" }],
    }),
  );
  await opened.history.save(
    recordOf("e2", "acme", "2026-10-20T09:00:00.000Z", { status: ExecutionHistoryStatus.Failed }),
  );
  await opened.history.save(recordOf("e3", "globex", "2026-10-18T09:00:00.000Z"));
  await opened.close();
});

afterAll(() => {
  rmSync(CWD, { recursive: true, force: true });
});

const run = async (argv: readonly string[], base: readonly string[] = BASE) => {
  const call = await agboss([...argv, ...base, "--json"], CWD, ENV);
  return { code: call.code, call, body: envelope(call) as Json };
};

/** Every kept record as its row, and the schema's stamp. */
function rowsKept(): unknown {
  const database = new DatabaseSync(ENV.AGBOSS_SQLITE_TEST_PATH, { readOnly: true });
  try {
    return [
      database.prepare("SELECT * FROM execution_history ORDER BY 1, 2").all(),
      database.prepare("SELECT * FROM agboss_schema").all(),
    ];
  } finally {
    database.close();
  }
}

it("a read-only server reads the kept records and changes none (#1849)", async () => {
  const before = rowsKept();
  const release = openStoragesForReading();
  try {
    const listed = await run(["executions", "list", "--tenant", "acme"]);
    const got = await run(["executions", "get", "e1", "--tenant", "acme"]);

    expect(listed.code, listed.call.stderr).toBe(0);
    expect(listed.body.result?.items?.map((item) => item.executionId)).toEqual(["e1", "e2"]);
    expect(got.code, got.call.stderr).toBe(0);
    expect(got.body.result).toMatchObject({ executionId: "e1", status: "finished" });
  } finally {
    release();
  }
  expect(rowsKept()).toEqual(before);
});

describe("AC3: executions list", () => {
  it("AC3: is compact by default: the header and the figures, never a step, an input or an output", async () => {
    const { code, body, call } = await run(["executions", "list", "--tenant", "acme"]);

    expect(code, call.stderr).toBe(0);
    const [first, second] = body.result?.items ?? [];
    expect(first).toEqual({
      executionId: "e1",
      threadId: "thread-e1",
      tenantId: "acme",
      workflow: "eval-desk-workflow",
      workflowVersion: "1.0.0",
      start: "desk-workflow-start",
      finish: "desk-workflow-finish",
      status: "finished",
      startedAt: "2026-10-16T09:00:00.000Z",
      endedAt: "2026-10-16T09:00:00.000Z",
      totalUsd: 0.25,
      totalTokens: 30,
      activeDurationMs: 1_500,
      feedbackCount: 0,
      anomalyCodes: ["agent.tool-spin"],
    });
    expect(second).toMatchObject({ executionId: "e2", status: "failed" });
    expect(call.stdout).not.toContain("Refund order 7");
  });

  it("AC3: --full gives the whole records", async () => {
    const { body } = await run(["executions", "list", "--tenant", "acme", "--full"]);

    expect(body.result?.items?.[0]).toMatchObject({
      executionId: "e1",
      input: { text: "Refund order 7 for <email>" },
      steps: [],
    });
  });

  it("AC3: reads one tenant, every tenant, a workflow or a status", async () => {
    const all = await run(["executions", "list", "--all-tenants"]);
    const failed = await run(["executions", "list", "--all-tenants", "--status", "failed"]);
    const other = await run([
      "executions",
      "list",
      "--all-tenants",
      "--workflow",
      "no-such-workflow",
    ]);
    const globex = await run(["executions", "list", "--tenant", "globex"]);

    expect(all.body.result?.items?.map((item) => item.executionId)).toEqual(["e1", "e3", "e2"]);
    expect(failed.body.result?.items?.map((item) => item.executionId)).toEqual(["e2"]);
    expect(other.body.result?.items).toEqual([]);
    expect(globex.body.result?.items?.map((item) => item.executionId)).toEqual(["e3"]);
  });

  it("AC3: pages with --limit and --cursor", async () => {
    const first = await run(["executions", "list", "--all-tenants", "--limit", "2"]);
    const next = await run([
      "executions",
      "list",
      "--all-tenants",
      "--limit",
      "2",
      "--cursor",
      String(first.body.result?.nextCursor),
    ]);

    expect(first.body.result?.items).toHaveLength(2);
    expect(next.body.result?.items?.map((item) => item.executionId)).toEqual(["e2"]);
    expect(next.body.result).not.toHaveProperty("nextCursor");
  });

  it("AC3: a bad status, limit or scope is a usage error (exit 2)", async () => {
    const status = await run(["executions", "list", "--all-tenants", "--status", "weird"]);
    const limit = await run(["executions", "list", "--all-tenants", "--limit", "1001"]);
    const both = await run(["executions", "list", "--all-tenants", "--tenant", "acme"]);

    expect([status.code, limit.code, both.code]).toEqual([2, 2, 2]);
    expect(limit.body.error).toMatchObject({ code: "usage.option-value" });
  });

  it.each([[["feedback", "e1", "--score", "1", "--kind", "thumbs"]], [["list"]], [["get", "e1"]]])(
    "AC3, #1626 T6: %j on an application that keeps no records is records.not-kept, exit 3",
    async (argv) => {
      const call = await agboss(
        ["executions", ...argv, "--application", NOT_KEPT, "--json"],
        CWD,
        ENV,
      );

      expect(call.code).toBe(3);
      expect(envelope(call)).toMatchObject({
        ok: false,
        error: { code: "records.not-kept", exitCode: 3 },
      });
    },
  );
});

describe("AC3: executions get", () => {
  it("AC3: reads one record whole", async () => {
    const { code, body } = await run(["executions", "get", "e3", "--tenant", "globex"]);

    expect(code).toBe(0);
    expect(body.result).toMatchObject({
      executionId: "e3",
      tenantId: "globex",
      input: { text: "Refund order 7 for <email>" },
    });
  });

  it("AC3: --output writes the record to the file and prints only { output, bytes }", async () => {
    const { code, body, call } = await run([
      "executions",
      "get",
      "e1",
      "--tenant",
      "acme",
      "--output",
      "out/e1.json",
    ]);

    expect(code, call.stderr).toBe(0);
    const text = readFileSync(join(CWD, "out", "e1.json"), "utf8");
    expect(body.result).toEqual({ output: "out/e1.json", bytes: Buffer.byteLength(text) });
    expect(JSON.parse(text)).toMatchObject({
      executionId: "e1",
      input: { text: "Refund order 7 for <email>" },
    });
    expect(call.stdout).not.toContain("Refund order 7");
  });

  it("AC3: another tenant's execution, or none, is records.not-found, exit 3", async () => {
    const other = await run(["executions", "get", "e1", "--tenant", "globex"]);
    const none = await run(["executions", "get", "no-such", "--tenant", "acme"]);
    const missing = await run(["executions", "get"]);

    expect([other.code, none.code]).toEqual([3, 3]);
    expect(other.body.error).toMatchObject({ code: "records.not-found" });
    expect(missing.body.error).toMatchObject({ code: "usage.missing-argument" });
  });
});

describe("AC3: executions audit, outbound and pending-outbound", () => {
  it("AC3: an execution with none has none: an empty list, exit 0", async () => {
    const audit = await run(["executions", "audit", "e1", "--tenant", "acme"]);
    const outbound = await run(["executions", "outbound", "e1", "--tenant", "acme"]);
    const pending = await run(["executions", "pending-outbound", "--tenant", "acme"]);

    expect([audit.code, outbound.code, pending.code]).toEqual([0, 0, 0]);
    expect(audit.body.result).toEqual([]);
    expect(outbound.body.result).toEqual([]);
    expect(pending.body.result).toEqual({ calls: [] });
  });

  it("AC3: a limit past 1000 is a usage error", async () => {
    const bad = await run(["executions", "pending-outbound", "--limit", "5000"]);

    expect(bad.code).toBe(2);
  });
});

describe("#1843: executions settle-outbound", () => {
  const SETTLE = ["executions", "settle-outbound"] as const;
  const WORD = ["--tenant", "acme", "--reason", "seen in the books", "--actor", "ada"] as const;

  const settle = (argv: readonly string[]) =>
    run([...SETTLE, ...argv], ["--application", KEPT_CALLS]);

  /** A call left pending long ago, as the store keeps it. */
  const seed = (id: string): void => {
    const database = new DatabaseSync(ENV.AGBOSS_SQLITE_TEST_PATH);
    const record = {
      ...{ tenantId: "acme", rootExecutionId: "e1", executionId: "e1", leaseExecutionId: "e1" },
      ...{ workflow: "eval-desk-workflow", name: "charge", target: "bank", operation: "transfer" },
      ...{ idempotencyKey: id, request: "{}", attempt: 1, attemptOwner: "o-1", status: "pending" },
      ...{ step: { nodeId: "desk-agent", visitNumber: 1 }, token: 1, ttl: null, timeout: 1000 },
      ...{ recordedAt: "2026-10-16T09:00:00.000Z", attemptStartedAt: "2026-10-16T09:00:00.000Z" },
    };
    database
      .prepare(
        "INSERT INTO outbound_calls (scope_key, idempotency_key, name, tenant_id, root_execution_id, status, record) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("acme:e1", id, "charge", "acme", "e1", "pending", JSON.stringify(record));
    database.close();
  };

  it("settles a pending call; a second word is outbound-call.not-pending, exit 4", async () => {
    await run(
      ["executions", "pending-outbound", "--tenant", "acme"],
      ["--application", KEPT_CALLS],
    );
    seed("wire-1");
    const settled = await settle([
      ...["wire-1", "--outcome", "executed", "--result", '{"paid":"p-1"}'],
      ...[...WORD, "--org", "bank", "--yes"],
    ]);
    const again = await settle(["wire-1", "--outcome", "not-executed", ...WORD, "--yes"]);

    expect(settled.code, settled.call.stderr).toBe(0);
    expect(settled.body.result).toMatchObject({
      status: "completed",
      result: '{"paid":"p-1"}',
      settlement: { outcome: "executed", actor: { id: "ada", orgId: "bank" } },
    });
    expect(again.code).toBe(4);
    expect(again.body.error).toMatchObject({ code: "outbound-call.not-pending" });
  });

  it("a call of another tenant, or none, is outbound-call.unknown, exit 2", async () => {
    const none = await settle(["no-such", "--outcome", "executed", ...WORD, "--yes"]);

    expect(none.code).toBe(2);
    expect(none.body.error).toMatchObject({ code: "outbound-call.unknown" });
  });

  it.each([
    ["usage.confirmation-required", ["--outcome", "executed", ...WORD]],
    ["usage.missing-option", [...WORD, "--yes"]],
    ["usage.missing-option", ["--outcome", "executed", "--actor", "ada", "--yes"]],
    ["usage.missing-option", ["--outcome", "executed", "--reason", "seen", "--yes"]],
    ["usage.option-value", ["--outcome", "maybe", ...WORD, "--yes"]],
    ["usage.option-value", ["--outcome", "executed", "--result", "{card 4242", ...WORD, "--yes"]],
  ])("is %s before the application starts", async (code, options) => {
    const refused = await settle(["wire-2", ...options]);

    expect(refused.code).toBe(2);
    expect(refused.body.error).toMatchObject({ code });
    expect(JSON.stringify(refused.body.error)).not.toContain("4242");
  });
});

describe("AC3: executions feedback", () => {
  it("AC3: appends the entry (append-only) and get shows it", async () => {
    const fed = await run([
      "executions",
      "feedback",
      "e2",
      "--tenant",
      "acme",
      "--score",
      "1",
      "--kind",
      "operator-review",
      "--comment",
      "clean resolution",
      "--tag",
      "refund",
      "--tag",
      "vip",
      "--outcome",
      "resolved",
    ]);
    const got = await run(["executions", "get", "e2", "--tenant", "acme"]);
    const listed = await run(["executions", "list", "--tenant", "acme"]);

    expect(fed.code, fed.call.stderr).toBe(0);
    expect(fed.body.result).toEqual({ appended: true });
    expect((got.body.result?.feedback as Record<string, unknown>[])[0]).toMatchObject({
      score: 1,
      kind: "operator-review",
      comment: "clean resolution",
      tags: ["refund", "vip"],
      outcome: "resolved",
    });
    expect(listed.body.result?.items?.find((item) => item.executionId === "e2")).toMatchObject({
      feedbackCount: 1,
    });
  });

  it("AC3: an execution nobody kept is records.not-found (exit 3); a score or kind that is not valid is a usage error", async () => {
    const none = await run([
      "executions",
      "feedback",
      "no-such",
      "--tenant",
      "acme",
      "--score",
      "0",
      "--kind",
      "thumbs",
    ]);
    const score = await run([
      "executions",
      "feedback",
      "e1",
      "--tenant",
      "acme",
      "--score",
      "2",
      "--kind",
      "thumbs",
    ]);
    const noScore = await run([
      "executions",
      "feedback",
      "e1",
      "--tenant",
      "acme",
      "--kind",
      "thumbs",
    ]);
    const noKind = await run(["executions", "feedback", "e1", "--tenant", "acme", "--score", "1"]);
    const kind = await run([
      "executions",
      "feedback",
      "e1",
      "--tenant",
      "acme",
      "--score",
      "1",
      "--kind",
      "bad kind!",
    ]);

    expect(none.code).toBe(3);
    expect(none.body.error).toMatchObject({ code: "records.not-found" });
    expect(score.body.error).toMatchObject({ code: "usage.option-value" });
    expect(noScore.body.error).toMatchObject({ code: "usage.missing-option" });
    expect(noKind.body.error).toMatchObject({ code: "usage.missing-option" });
    expect(kind.code).toBe(2);
  });
});

describe("AC3: export and stats are what they were", () => {
  it("AC3: export writes the masked JSON Lines and prints how many and where; the flags and the envelope are unchanged", async () => {
    const call = await agboss(
      ["executions", "export", ...BASE, "--all-tenants", "--out", "all.jsonl", "--json"],
      CWD,
      ENV,
    );

    expect(call.code, call.stderr).toBe(0);
    expect(envelope(call)).toMatchObject({
      ok: true,
      command: "executions",
      result: { records: 3, tenantId: null, file: "all.jsonl" },
    });
    expect(readFileSync(join(CWD, "all.jsonl"), "utf8").trimEnd().split("\n")).toHaveLength(3);
  });

  it("AC3: stats still needs a tenant or --all-tenants", async () => {
    const call = await agboss(["executions", "stats", ...BASE, "--json"], CWD, ENV);

    expect(call.code).toBe(2);
    expect(envelope(call)).toMatchObject({ error: { code: "records.tenant-required" } });
  });

  it("AC3: an unknown verb is a usage error naming the verbs", async () => {
    const call = await agboss(["executions", "nope", ...BASE, "--json"], CWD, ENV);

    expect(call.code).toBe(2);
  });
});
