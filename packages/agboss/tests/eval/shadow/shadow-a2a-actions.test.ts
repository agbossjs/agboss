/**
 * #1586 — what a kept execution records of its A2A calls and its (child) workflows' actions, and what a shadow replay
 * (#1477) serves from it: the root's and a child's actions with their arguments (a void one, a failing one, a
 * grandchild's), a code router's calls to an A2A agent (`execute`, `agentCard`, `send`, `getTask`), every one read
 * back from the SQLite history through the export's JSON; replayed through the same candidate every call is served and
 * the replay matches, through a candidate that asks the agent another question the replay is `diverged-boundary` with
 * the boundary and the name and no argument, and a record 0.1.3 kept (none of the new fields) fails closed.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../../src/index.js";
import { historyRecordsOf, openExecutionHistory } from "../../../src/internal.js";
import { executionHistoryRecordOfJson } from "../../../src/stores/index.js";
import type { ExecutionHistoryRecord } from "../../../src/stores/index.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { ActionCallStatus } from "../../../src/flow/runtime/action-calls.js";
import { A2ACallOperation, A2ACallStatus } from "../../../src/flow/runtime/a2a-calls.js";
import { SpendMeter } from "../../../src/eval/run/spend-meter.js";
import { shadowReplay } from "../../../src/eval/shadow/shadow-replay.js";
import { ShadowBoundary, ShadowDivergenceKind } from "../../../src/eval/shadow/shadow-kinds.js";
import { usd } from "../../../src/units/index.js";
import { execute } from "../../helpers/flow.js";
import { agentOf, callsApplicationOf, callsEffects, depot } from "./fixtures/calls.application.js";

const ASK = "where is order 7?";
const BOOM = "boom: where is order 8?";

let dir = "";
let records: ExecutionHistoryRecord[] = [];

const envOf = (): NodeJS.ProcessEnv => ({
  AGBOSS_SQLITE_TEST_PATH: join(dir, "production.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "calls-replay-test-idempotency-secret-0123456789",
});

const recordOfText = (text: string): ExecutionHistoryRecord => {
  const found = records.find((one) => JSON.stringify(one.input).includes(text));
  if (found === undefined) throw new Error(`no kept execution of "${text}"`);
  return found;
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "agboss-shadow-calls-"));
  depot.fetcher = agentOf().fetcher;
  const { CallsApplication, CallsStart } = callsApplicationOf();
  const app = await createTestAppWith(CallsApplication, {
    processEnv: envOf(),
    handleSignals: false,
  });
  try {
    for (const text of [ASK, BOOM]) {
      const output = await execute(app, CallsStart, { text }, { tenant: { tenantId: "acme" } });
      expect(output.status).toBe(ExecutionStatus.Finished);
    }
  } finally {
    await app.close();
  }
  const opened = await openExecutionHistory(CallsApplication, { processEnv: envOf() });
  const file = join(dir, "traces.jsonl");
  try {
    const kept: ExecutionHistoryRecord[] = [];
    const reading = { from: new Date(0), to: new Date("9999-01-01"), tenantId: "acme" };
    for await (const record of historyRecordsOf(opened.history, reading)) kept.push(record);
    writeFileSync(file, kept.map((record) => `${JSON.stringify(record)}\n`).join(""));
  } finally {
    await opened.close();
  }
  // what a store's export holds: read back through JSON, as `shadow-replay --records` reads it
  records = readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => executionHistoryRecordOfJson(JSON.parse(line)));
}, 60_000);

afterAll(() => {
  depot.fetcher = () => Promise.reject(new Error("no depot agent"));
});

const replayed = (application: unknown, kept: readonly ExecutionHistoryRecord[] = records) =>
  shadowReplay({
    application: application as never,
    build: { processEnv: envOf() },
    records: kept,
    limit: 100,
    sample: 1,
    concurrency: 1,
    meter: new SpendMeter({ maxSpendUsd: usd(10) }),
    saltOverride: undefined,
  });

describe("#1586 AC1: what the kept execution records", () => {
  it("AC1: the root's actions and a code router's calls to an A2A agent, each with its arguments and answer", () => {
    const record = recordOfText(ASK);

    expect(record.actionCalls?.map((call) => [call.step.component.name, call.status])).toEqual([
      ["classify-action", ActionCallStatus.Succeeded],
    ]);
    expect(record.actionCalls?.[0]).toMatchObject({ variant: "ApprovedDto" });
    expect(record.a2aCalls?.map((call) => [call.agent, call.operation, call.status])).toEqual([
      ["depot-agent", A2ACallOperation.Execute, A2ACallStatus.Succeeded],
      ["depot-agent", A2ACallOperation.AgentCard, A2ACallStatus.Succeeded],
      ["depot-agent", A2ACallOperation.Send, A2ACallStatus.Succeeded],
      ["depot-agent", A2ACallOperation.GetTask, A2ACallStatus.Succeeded],
    ]);
    expect(record.a2aCalls?.[0]).toMatchObject({
      key: "run",
      input: { text: ASK },
      output: { text: "in the depot" },
      step: { nodeId: "depot-router" },
    });
    expect(record.a2aCalls?.[3]?.input).toEqual({ taskId: expect.any(String) });
  });

  it("AC1: a child's actions: a value with its arguments and output, a void one with no output key", () => {
    const [child] = recordOfText(ASK).children;

    expect(child?.actionCalls?.map((call) => call.step.component.name)).toEqual([
      "double-action",
      "audit-action",
    ]);
    expect(child?.actionCalls?.[0]).toMatchObject({
      status: ActionCallStatus.Succeeded,
      input: { message: { text: ASK } },
      output: { text: `${ASK}${ASK}` },
    });
    const [, audit] = child?.actionCalls ?? [];
    expect(audit).toMatchObject({ status: ActionCallStatus.Succeeded });
    expect(audit && "output" in audit).toBe(false);
    expect(child?.scope?.map((value) => value.slot)).toContain("DoubledDto");
  });

  it("AC1: a grandchild's action is kept in its own record", () => {
    const [grandchild] = recordOfText(ASK).children[0]?.children ?? [];

    expect(grandchild?.actionCalls?.map((call) => call.step.component.name)).toEqual([
      "stamp-action",
    ]);
  });

  it("AC1: a failed child's action is kept with its code and no output, though its failure ended the child", () => {
    const [failed] = recordOfText(BOOM).children;

    expect(failed?.actionCalls).toHaveLength(1);
    const [call] = failed?.actionCalls ?? [];
    expect(call).toMatchObject({
      status: ActionCallStatus.Failed,
      input: { message: { text: BOOM } },
      error: { code: "step.action" },
    });
    expect(call && "output" in call).toBe(false);
  });
});

describe("#1586 AC1: what a shadow replay serves of them", () => {
  it("AC1: replayed through the same build every call is served and each execution matches, nothing run for real", async () => {
    const effects = { ...callsEffects };
    const { CallsApplication } = callsApplicationOf();

    const run = await replayed(CallsApplication);

    expect(run.replays.map((replay) => replay.kind)).toEqual([
      ShadowDivergenceKind.Matched,
      ShadowDivergenceKind.Matched,
    ]);
    const order7 = run.replays.find(
      (replay) => replay.executionId === recordOfText(ASK).executionId,
    );
    // the router's four A2A calls, the classify, the child's two actions and the grandchild's one
    expect(order7?.served).toBe(8);
    expect(callsEffects).toEqual(effects);
  });

  it("AC1: a candidate that asks the agent another question diverges at the A2A boundary, naming no argument", async () => {
    const { CallsApplication } = callsApplicationOf((text) => `${text} (please hurry)`);

    const run = await replayed(CallsApplication);

    const replay = run.replays.find((one) => one.executionId === recordOfText(ASK).executionId);
    expect(replay).toMatchObject({
      kind: ShadowDivergenceKind.DivergedBoundary,
      boundary: { boundary: ShadowBoundary.A2A, name: "depot-agent.execute" },
    });
    expect(JSON.stringify(replay)).not.toContain("hurry");
  });

  it("AC3: a record 0.1.3 kept — no action calls, no A2A calls, no child scope — fails closed at the boundary, never crashes", async () => {
    const { CallsApplication } = callsApplicationOf();
    const legacy = records.map((record) =>
      executionHistoryRecordOfJson(
        JSON.parse(
          JSON.stringify(
            Object.fromEntries(
              Object.entries(record).filter(
                ([key]) => !["actionCalls", "a2aCalls", "fileTranscripts"].includes(key),
              ),
            ),
          ),
        ),
      ),
    );

    const run = await replayed(CallsApplication, legacy);

    expect(
      run.replays.every((replay) => replay.kind === ShadowDivergenceKind.DivergedBoundary),
    ).toBe(true);
    expect(run.replays[0]?.boundary?.boundary).toBe(ShadowBoundary.A2A);
  });
});
