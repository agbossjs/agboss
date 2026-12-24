/**
 * #1664 AC4: `/control/v1/reflections/*` — every role reads its own tenants, only an admin reads across them, a query that cannot
 * be meant is refused before the store is asked, and no answer holds the owner of a thread or a text of a run.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { ReflectionRecorder } from "../../../src/reflection/recorder.js";
import { ReflectionService } from "../../../src/reflection/service.js";
import { errorOf, recordNow, runOf, SETTINGS, visit } from "../../reflection/run-facts.js";
import { ExecutionHistoryStatus } from "../../../src/infrastructure/execution-history-types.js";
import { fakeApp, get, post, serve, TOKENS, type FakeApp, type Served } from "./listener-fixture.js";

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

  it("reads one sample by its execution, and 404 when none is kept", async () => {
    await read("/samples/run%2F1?tenantId=acme");
    fake.outcomes.set("getSample", undefined);
    const gone = await read("/samples/run-9");

    expect(fake.calls[0]).toEqual({
      method: "getSample",
      args: [{ tenantId: "acme", executionId: "run/1" }],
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
    "/samples/run-1?showText=true",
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
