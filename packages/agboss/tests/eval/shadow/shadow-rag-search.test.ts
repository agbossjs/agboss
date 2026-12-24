/**
 * #1477, #1621 — a kept search of a knowledge base answers the same search only: its query, its `topK` as resolved, its
 * scope and its filter. A candidate that retrieves in another way is `diverged-boundary` (its verdict was `matched` on the
 * passages of a search it does not make), and a record that does not say how it searched answers none.
 */
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { Class } from "../../../src/components/injection.js";
import { ExecutionStatus } from "../../../src/index.js";
import { historyRecordsOf, openExecutionHistory } from "../../../src/internal.js";
import { RagScope } from "../../../src/rag/index.js";
import { executionHistoryRecordOfJson } from "../../../src/stores/index.js";
import type { ExecutionHistoryRecord } from "../../../src/stores/index.js";
import { NOT_COMPARABLE } from "../../../src/rag/search-identity.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { SpendMeter } from "../../../src/eval/run/spend-meter.js";
import { shadowReplay } from "../../../src/eval/shadow/shadow-replay.js";
import {
  ShadowBoundary,
  ShadowDivergenceKind,
  type ShadowReplay,
} from "../../../src/eval/shadow/shadow-kinds.js";
import { usd } from "../../../src/units/index.js";
import { execute } from "../../helpers/flow.js";
import { handbookApplicationOf, type HandbookSearch } from "./fixtures/handbook.application.js";

let env: NodeJS.ProcessEnv;
let directory: string;

/** Whom a search is narrowed to: an address a policy finds, a name none does. */
const AUTHOR = "ann.smith@example.com";
const TEAM = "Margaret Hollingworth";

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "agboss-shadow-rag-"));
  env = {
    AGBOSS_SQLITE_TEST_PATH: join(directory, "kept.db"),
    AGBOSS_SQLITE_TEST_IDEMPOTENCY: "shadow-rag-test-idempotency-secret-0123456789",
    HANDBOOK_PII_SECRET: "shadow-rag-test-pii-secret-0123456789-abcdef",
  };
});

/** One execution of production, as its history's export holds it. */
async function keptOf(text: string, search: HandbookSearch = {}): Promise<ExecutionHistoryRecord> {
  const { HandbookApplication, HandbookStart } = handbookApplicationOf(search);
  const app = await createTestAppWith(HandbookApplication, {
    processEnv: env,
    handleSignals: false,
  });
  const ran = await execute(app, HandbookStart, { text });
  await app.close();
  expect(ran.status).toBe(ExecutionStatus.Finished);
  const opened = await openExecutionHistory(HandbookApplication, { processEnv: env });
  try {
    const all = { from: new Date(0), to: new Date("9999-01-01"), tenantId: "default" };
    for await (const record of historyRecordsOf(opened.history, all))
      if (record.executionId === ran.executionId)
        return executionHistoryRecordOfJson(JSON.parse(JSON.stringify(record)));
  } finally {
    await opened.close();
  }
  throw new Error("the execution was not kept");
}

async function replayOf(
  record: ExecutionHistoryRecord,
  application: Class,
  processEnv: NodeJS.ProcessEnv = env,
): Promise<ShadowReplay | undefined> {
  const run = await shadowReplay({
    application,
    build: { processEnv },
    records: [record],
    limit: 1,
    sample: 1,
    concurrency: 1,
    meter: new SpendMeter({ maxSpendUsd: usd(1) }),
    saltOverride: undefined,
  });
  return run.replays[0];
}

const MISSED = {
  kind: ShadowDivergenceKind.DivergedBoundary,
  boundary: { boundary: ShadowBoundary.Rag, name: "handbook-rag" },
  served: 0,
};

describe("a shadow replay's knowledge base", () => {
  it("answers a candidate that makes the same search", async () => {
    const record = await keptOf("a question");

    expect(await replayOf(record, handbookApplicationOf().HandbookApplication)).toMatchObject({
      kind: ShadowDivergenceKind.Matched,
      served: 1,
    });
  });

  it.each<[string, HandbookSearch]>([
    ["topK", { topK: 3 }],
    ["scope", { scope: RagScope.Shared }],
    ["scope's id", { scopeId: "legal" }],
  ])("does not answer a candidate with another %s: diverged-boundary", async (_, search) => {
    const record = await keptOf("a question");

    expect(await replayOf(record, handbookApplicationOf(search).HandbookApplication)).toMatchObject(
      MISSED,
    );
  });

  it("answers no search from a record that does not say how it searched", async () => {
    const record = await keptOf("a question");
    const silent = {
      ...record,
      retrievals: record.retrievals.map((one) =>
        Object.fromEntries(Object.entries(one).filter(([key]) => key !== "search")),
      ),
    };

    const replay = await replayOf(
      executionHistoryRecordOfJson(JSON.parse(JSON.stringify(silent))),
      handbookApplicationOf().HandbookApplication,
    );

    expect(replay).toMatchObject(MISSED);
  });
});

describe("a kept search", () => {
  const asked = "search the handbook";
  const DIGEST = /^[a-p]{64}$/;

  it("says its topK and its scope; its filter and its custom id as digests, an owner or a tenant by the scope alone", async () => {
    const filtered = await keptOf(asked, { filter: { year: 2026, tags: ["a"] } });
    const tenant = await keptOf(asked, { scope: RagScope.Tenant });

    const [before, narrowed] = filtered.retrievals.map((one) => one.search);
    expect(before).toEqual({ topK: 2, scope: "custom", scopeId: expect.stringMatching(DIGEST) });
    expect(narrowed).toEqual({ ...before, filter: expect.stringMatching(DIGEST) });
    expect(narrowed?.filter).not.toBe(before?.scopeId);
    expect(tenant.retrievals.map((one) => one.search)).toEqual([
      { topK: 2, scope: "tenant" },
      { topK: 2, scope: "tenant" },
    ]);
  });

  it.each([false, true])(
    "names nobody it was narrowed to: not in the store, the export or the report (in a child: %s)",
    async (inChild) => {
      const search = { filter: { author: AUTHOR, team: TEAM }, scopeId: AUTHOR, inChild };
      const record = await keptOf(asked, search);
      const searches = inChild
        ? record.children.flatMap((child) => child.retrievals)
        : record.retrievals;
      expect(searches.map((one) => one.search?.scopeId)).toEqual([
        expect.stringMatching(DIGEST),
        expect.stringMatching(DIGEST),
      ]);
      const replay = await replayOf(record, handbookApplicationOf(search).HandbookApplication);
      expect(replay?.kind).toBe(ShadowDivergenceKind.Matched);

      const stored = readdirSync(directory).map((file) =>
        readFileSync(join(directory, file)).toString("latin1"),
      );
      for (const text of [...stored, JSON.stringify(record), JSON.stringify(replay)]) {
        expect(text).not.toContain(TEAM);
        expect(text).not.toContain(AUTHOR);
      }
    },
  );
});

describe("the key a kept search is digested under", () => {
  const question = "a question";

  it("is the application's: a machine that has it replays the record, one with another does not", async () => {
    const record = await keptOf(question);
    const { HandbookApplication } = handbookApplicationOf();
    const elsewhere = {
      ...env,
      AGBOSS_SQLITE_TEST_PATH: ":memory:",
      AGBOSS_SQLITE_TEST_IDEMPOTENCY: "another-machine-idempotency-secret-0123456789",
    };

    expect(await replayOf(record, HandbookApplication, elsewhere)).toMatchObject({
      kind: ShadowDivergenceKind.Matched,
      served: 1,
    });
    const other = { ...elsewhere, HANDBOOK_PII_SECRET: "another-pii-secret-0123456789-abcdefghi" };
    expect(await replayOf(record, HandbookApplication, other)).toMatchObject(MISSED);
  });

  it("rotated, answers no search kept under the previous one", async () => {
    const record = await keptOf(question);
    const rotated = {
      ...env,
      HANDBOOK_PII_SECRET: "the-next-pii-secret-0123456789-abcdefghij",
      HANDBOOK_PREVIOUS_PII_SECRET: env.HANDBOOK_PII_SECRET,
    };

    expect(
      await replayOf(record, handbookApplicationOf().HandbookApplication, rotated),
    ).toMatchObject(MISSED);
  });

  it("missing, left a mark in the record that equals none, the candidate's own included", async () => {
    const record = await keptOf(question);
    const keyless = {
      ...record,
      retrievals: record.retrievals.map((one) => ({
        ...one,
        search: { topK: 2, scope: RagScope.Custom, scopeId: NOT_COMPARABLE },
      })),
    };

    expect(await replayOf(keyless, handbookApplicationOf().HandbookApplication)).toMatchObject(
      MISSED,
    );
  });
});
