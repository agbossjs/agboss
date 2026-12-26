/**
 * #1664 AC4: `/control/v1/reflections/*` — every role reads its own tenants, only an admin reads across them, a query that cannot
 * be meant is refused before the store is asked, and no answer holds the owner of a thread or a text of a run.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { JudgeRefusal, ReflectionJudgeRefusedError } from "../../../src/reflection/live-judges.js";
import { ReflectionScoreKeyError } from "../../../src/reflection/scoring.js";
import { usd } from "../../../src/units/index.js";
import { ReflectionRecorder } from "../../../src/reflection/recorder.js";
import { ReflectionService } from "../../../src/reflection/service.js";
import { errorOf, recordNow, runOf, SETTINGS, visit } from "../../reflection/run-facts.js";
import { ExecutionHistoryStatus } from "../../../src/infrastructure/execution-history-types.js";
import { until } from "../../helpers/until.js";
import {
  fakeApp,
  get,
  post,
  serve,
  TOKENS,
  type FakeApp,
  type Served,
} from "./listener-fixture.js";

const BASE = "/control/v1/reflections";
const WEEK_MS = 7 * 86_400_000;

let fake: FakeApp;
let served: Served;
beforeEach(async () => {
  fake = fakeApp();
  served = await serve(fake);
});
afterEach(async () => {
  await served.stop();
});

const read = (path: string, token: string = TOKENS.viewer) => get(served, `${BASE}${path}`, token);

/** Resolves once `signal` aborts, or at once when it has. */
const abortOf = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else
      signal.addEventListener("abort", () => {
        resolve();
      });
  });

describe("#1664: who may read the reflections", () => {
  it.each(["/summary", "/hotspots", "/anomalies", "/samples/run-1"])(
    "GET %s: every role in its tenant, 401 for a stranger, 403 outside the caller's tenants",
    async (path) => {
      expect((await get(served, `${BASE}${path}`, undefined)).status).toBe(401);
      const outside = await read(`${path}?tenantId=other`, TOKENS.acme);
      expect(outside.status).toBe(403);
      expect(outside.body.error?.code).toBe("control.tenant-forbidden");
      expect(fake.calls).toEqual([]);

      for (const token of [TOKENS.viewer, TOKENS.operator, TOKENS.eraser, TOKENS.admin])
        expect((await read(`${path}?tenantId=acme`, token)).status).toBe(200);
      expect(fake.calls).toHaveLength(4);
      expect(fake.calls[0]?.args[0]).toMatchObject({ tenantId: "acme" });
    },
  );

  it("allTenants is an admin's, on the summary alone", async () => {
    for (const token of [TOKENS.viewer, TOKENS.operator, TOKENS.eraser, TOKENS.acme])
      expect((await read("/summary?allTenants=true", token)).status).toBe(403);
    expect(fake.calls).toEqual([]);

    expect((await read("/summary?allTenants=true", TOKENS.admin)).status).toBe(200);
    expect(fake.calls[0]?.args[0]).toMatchObject({ allTenants: true });
    expect(fake.calls[0]?.args[0]).not.toHaveProperty("tenantId");

    for (const path of ["/hotspots", "/anomalies", "/samples/run-1"])
      expect((await read(`${path}?allTenants=true`, TOKENS.admin)).status).toBe(400);
    expect(fake.calls).toHaveLength(1);
  });

  it("they are reads: another method is 405", async () => {
    expect((await post(served, `${BASE}/summary`, TOKENS.admin)).status).toBe(405);
  });
});

describe("#1664: what the application is asked", () => {
  it("reads the last 7 days of the default tenant when the query names nothing", async () => {
    await read("/summary");
    await read("/hotspots");

    const sinceMs = fake.clock.now().getTime() - WEEK_MS;
    expect(fake.calls).toEqual([
      { method: "summarize", args: [{ tenantId: "default", sinceMs }] },
      { method: "detectHotspots", args: [{ tenantId: "default", sinceMs }] },
    ]);
  });

  it("hands over the window and the slice the query names", async () => {
    const query =
      "tenantId=acme&since=2026-12-01&until=2026-12-02T10:00:00%2B02:00&workflow=support&buildId=b1&experimentId=e1&variantId=v1&includeCanaries=true";

    await read(`/summary?${query}`);
    await read(`/hotspots?${query}`);

    const asked = {
      tenantId: "acme",
      sinceMs: Date.UTC(2026, 11, 1),
      untilMs: Date.UTC(2026, 11, 2, 8),
      ...{ workflow: "support", buildId: "b1", experimentId: "e1", variantId: "v1" },
      scope: "include-canaries",
    };
    expect(fake.calls.map((call) => call.args)).toEqual([[asked], [asked]]);
  });

  it("includeCanaries=false reads the primary runs alone", async () => {
    await read("/summary?includeCanaries=false");

    expect(fake.calls[0]?.args[0]).toMatchObject({ scope: "primary" });
  });

  it("lists the samples of a kind, 100 of them unless told", async () => {
    fake.outcomes.set("listAnomalies", [{ executionId: "run-1" }]);

    const listed = await read(
      "/anomalies?tenantId=acme&bucket=tool-spin&workflow=support&since=2026-12-01&limit=1000",
    );
    await read("/anomalies");

    expect(listed.body).toEqual({ ok: true, data: [{ executionId: "run-1" }] });
    const sinceMs = fake.clock.now().getTime() - WEEK_MS;
    expect(fake.calls.map((call) => call.args)).toEqual([
      [
        {
          ...{ tenantId: "acme", sinceMs: Date.UTC(2026, 11, 1) },
          ...{ workflow: "support", bucketKind: "tool-spin", limit: 1000 },
        },
      ],
      [{ tenantId: "default", sinceMs, limit: 100 }],
    ]);
  });

  it("reads one sample by its execution, passes showText when requested, and 404 when none is kept", async () => {
    await read("/samples/run%2F1?tenantId=acme");
    await read("/samples/run-1?tenantId=acme&showText=false");
    await read("/samples/run-1?tenantId=acme&showText=true");
    fake.outcomes.set("getSample", undefined);
    const gone = await read("/samples/run-9");

    expect(fake.calls[0]).toEqual({
      method: "getSample",
      args: [{ tenantId: "acme", executionId: "run/1" }],
    });
    expect(fake.calls[1]).toEqual({
      method: "getSample",
      args: [{ tenantId: "acme", executionId: "run-1" }],
    });
    expect(fake.calls[2]).toEqual({
      method: "getSample",
      args: [{ tenantId: "acme", executionId: "run-1", showText: true }],
    });
    expect(gone.status).toBe(404);
    expect(gone.body.error?.code).toBe("records.not-found");
  });

  it.each([
    "/summary?since=yesterday",
    "/summary?since=2026-12-01T10:00",
    "/summary?until=2026-13-01",
    "/hotspots?since=2026-12-02&until=2026-12-02",
    "/hotspots?since=2026-12-03&until=2026-12-02",
    "/summary?includeCanaries=yes",
    "/summary?build=b1",
    "/anomalies?bucket=spin",
    "/anomalies?bucket=constructor",
    "/anomalies?limit=0",
    "/anomalies?limit=1001",
    "/anomalies?limit=x",
    "/samples/run-1?showText=yes",
  ])("GET %s is 400 and asks the application nothing", async (path) => {
    const refused = await read(path);

    expect(refused.status).toBe(400);
    expect(refused.body.error?.code).toBe("control.query-invalid");
    expect(fake.calls).toEqual([]);
  });
});

describe("#1664: what an answer holds", () => {
  it("names, codes and numbers of the real reads: never the owner of the thread", async () => {
    const store = new InMemoryReflectionRollupRepository(new InMemoryDatabase());
    const recorder = new ReflectionRecorder(store, SETTINGS, { warn: () => undefined });
    await recordNow(
      recorder,
      runOf([visit("clerk", 100)], {
        ownerId: "vera@example.com",
        status: ExecutionHistoryStatus.Failed,
        error: errorOf("limit.tool-spin"),
      }),
    );
    Object.assign(fake.app, { reflection: new ReflectionService(store) });

    const listed = await read("/anomalies?tenantId=acme&since=2020-01-01");
    const sample = await read("/samples/run-1?tenantId=acme");
    const summary = await read("/summary?tenantId=acme&since=2020-01-01");

    expect(listed.body.data).toMatchObject([{ executionId: "run-1", bucketKind: "tool-spin" }]);
    expect(sample.body.data).toMatchObject({ executionId: "run-1", structure: expect.anything() });
    expect(summary.body.data).toMatchObject({ totals: { totalRuns: 1, failedRuns: 1 } });
    expect(JSON.stringify([listed.body, sample.body, summary.body])).not.toContain("vera@");
  });
});

describe("#1664: POST /reflections/score-sample", () => {
  const score = (body: object, token: string = TOKENS.operator) =>
    post(served, `${BASE}/score-sample`, token, body);
  const asked = { tenantId: "acme", workflow: "support", maxSpendUsd: 0.5 };
  /** What every request is handed over with: it ends when the client leaves. */
  const signal = expect.any(AbortSignal) as unknown;

  it("is an operator's, in a tenant the caller reaches", async () => {
    expect((await score(asked, TOKENS.viewer)).status).toBe(403);
    expect((await score({ ...asked, tenantId: "other" }, TOKENS.acme)).status).toBe(403);
    expect(fake.calls).toEqual([]);

    expect((await score(asked, TOKENS.acme)).status).toBe(200);
  });

  it.each([
    ["no token", undefined, 401],
    ["an unknown token", "not-a-token-0123456789-0123456789-0123456789-01", 401],
    ["a viewer", TOKENS.viewer, 403],
    ["an eraser", TOKENS.eraser, 403],
  ])("spends nothing for %s: the application is never asked", async (_who, token, status) => {
    const answer = await post(served, `${BASE}/score-sample`, token, asked);

    expect(answer.status).toBe(status);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ["none", ""],
    ["null", ',"maxSpendUsd":null'],
    ["a number JSON reads as infinite", ',"maxSpendUsd":1e999'],
    ["infinite tokens", ',"maxTokens":1e999'],
    ["a negative amount", ',"maxSpendUsd":-1'],
    ["negative tokens", ',"maxTokens":-1'],
    ["a good one next to a bad one", ',"maxSpendUsd":1,"maxTokens":0'],
    ["tokens alone", ',"maxTokens":900'],
  ])("never runs without a spending limit: %s", async (_what, limit) => {
    const body = `{"tenantId":"acme","workflow":"support"${limit}}`;
    const answer = await post(served, `${BASE}/score-sample`, TOKENS.operator, body);

    expect(answer.status).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it("a limit in the query is no limit: the request is refused", async () => {
    const answer = await post(served, `${BASE}/score-sample?maxSpendUsd=1`, TOKENS.operator, {
      ...{ tenantId: "acme", workflow: "support" },
    });

    expect(answer.status).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it("hands the request over, and audits the counts and the cost", async () => {
    fake.outcomes.set("scoreSample", { passed: 2, failed: 1, spentUsd: 0.03, spentTokens: 90 });

    await score({ ...asked, maxTokens: 900, sampleRate: 0.5, since: "2026-12-01" });

    expect(fake.calls).toEqual([
      {
        method: "scoreSample",
        args: [
          { ...asked, maxTokens: 900, sampleRate: 0.5, sinceMs: Date.UTC(2026, 11, 1), signal },
        ],
      },
    ]);
    const audited = JSON.stringify(fake.lines);
    expect(audited).toContain("reflections.score-sample");
    expect(audited).toContain('"scored":3');
  });

  it.each([
    [{ maxSpendUsd: undefined }],
    [{ maxSpendUsd: 0 }],
    [{ maxSpendUsd: "1" }],
    [{ maxSpendUsd: undefined, maxTokens: 0 }],
    [{ sampleRate: 0 }],
    [{ sampleRate: 1.1 }],
    [{ since: "soon" }],
    [{ workflow: undefined }],
    [{ judges: ["tone-judge"] }],
    [{ idempotencyKey: "" }],
    [{ idempotencyKey: 7 }],
  ])("refuses %j before the application is asked", async (wrong) => {
    expect((await score({ ...asked, ...wrong })).status).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it("a judge that is refused is 409 with its code: nothing was changed", async () => {
    const refusal = JudgeRefusal.NoCertificate;
    fake.outcomes.set(
      "scoreSample",
      new ReflectionJudgeRefusedError({ workflow: "support", refusal }),
    );

    const answer = await score(asked);

    expect(answer.status).toBe(409);
    expect(answer.body.error?.code).toBe("reflection.judge-refused");
  });

  it("a client that leaves stops the scoring: its request's signal aborts, and the audit has what was scored until then", async () => {
    const started = new AbortController();
    const stopped = new AbortController();
    fake.outcomes.set("scoreSample", async (request: { readonly signal?: AbortSignal }) => {
      request.signal?.addEventListener("abort", () => {
        stopped.abort();
      });
      started.abort();
      await abortOf(stopped.signal);
      return { passed: 1, failed: 0, spentUsd: 0.01, spentTokens: 9, stoppedBy: "signal" };
    });
    const client = new AbortController();
    const answer = fetch(`${served.origin}${BASE}/score-sample`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKENS.operator}`, "content-type": "application/json" },
      body: JSON.stringify(asked),
      signal: client.signal,
    }).catch(() => "left");
    await abortOf(started.signal);

    client.abort();

    expect(await answer).toBe("left");
    await abortOf(stopped.signal);
    await until(
      () => JSON.stringify(fake.lines).includes('"scored":1'),
      "the audit entry of the scoring",
    );
  });

  it("hands over the caller's key; a request that still runs under it is 409, nothing changed", async () => {
    fake.outcomes.set("scoreSample", new ReflectionScoreKeyError({ isRunning: true }));

    const answer = await score({ ...asked, idempotencyKey: "nightly-24" });

    expect(fake.calls).toEqual([
      { method: "scoreSample", args: [{ ...asked, idempotencyKey: "nightly-24", signal }] },
    ]);
    expect(answer.status).toBe(409);
    expect(answer.body.error?.code).toBe("reflection.score-key-in-use");
    expect(JSON.stringify(fake.lines)).not.toContain("nightly-24");
  });

  it("the host's default stands in for a limit that is not named, its ceiling lowers a larger one", async () => {
    await served.stop();
    const reflectionScoring = { defaultSpendUsd: usd(0.2), spendCeilingUsd: usd(1) };
    served = await serve(fake, { reflectionScoring });

    await score({ ...asked, maxSpendUsd: undefined });
    await score({ ...asked, maxSpendUsd: 0.5 });
    await score({ ...asked, maxSpendUsd: 50 });

    const limits = fake.calls.map(({ args }) => (args[0] as { maxSpendUsd: number }).maxSpendUsd);
    expect(limits).toEqual([0.2, 0.5, 1]);
  });

  it("a ceiling alone is no limit a request did not name", async () => {
    await served.stop();
    served = await serve(fake, { reflectionScoring: { spendCeilingUsd: usd(1) } });

    expect((await score({ ...asked, maxSpendUsd: undefined })).status).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    { defaultSpendUsd: Number.NaN },
    { defaultSpendUsd: 0 },
    { spendCeilingUsd: Number.POSITIVE_INFINITY },
    { spendCeilingUsd: -1 },
  ])("a listener with %j does not start", async (limits) => {
    await expect(serve(fake, { reflectionScoring: limits as never })).rejects.toThrow(
      "[control.scoring-limit-invalid]",
    );
  });
});
