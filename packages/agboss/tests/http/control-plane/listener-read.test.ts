/**
 * #1626 (AC1, AC3): the listener and its read routes — nothing runs for a stranger, every route asks its capability and
 * its tenant, a viewer never gets a pause id, and what the application is asked is what the request said.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ValidationError } from "../../../src/core/error-families/effect-errors.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import { fakeApp, get, serve, TOKENS, type FakeApp, type Served } from "./listener-fixture.js";

const writeSse = vi.hoisted(() => vi.fn());
vi.mock("../../../src/http/execution-sse.js", () => ({
  writeExecutionSse: writeSse,
}));

let fake: FakeApp;
let served: Served;
beforeEach(async () => {
  fake = fakeApp();
  served = await serve(fake);
  writeSse.mockReset();
});
afterEach(async () => {
  await served.stop();
});

describe("#1626: the listener", () => {
  it("serves nothing but its base, and asks nobody about a path that is not under it", async () => {
    for (const path of ["/", "/control", "/control/v10/health", "/other/health"])
      expect((await get(served, path, TOKENS.admin)).status).toBe(404);
    expect(fake.calls).toEqual([]);
  });

  it("answers a request with no credentials 401 with its challenge, whatever it asks for, and runs nothing", async () => {
    for (const path of [
      "/control/v1/health",
      "/control/v1/executions/x",
      "/control/v1/nothing",
      "/control/v1",
    ]) {
      const answer = await get(served, path, undefined);
      expect(answer.status).toBe(401);
      expect(answer.headers.get("www-authenticate")).toBe('Bearer realm="agboss-control-plane"');
      expect(answer.body).toEqual({
        ok: false,
        error: { code: "control.unauthenticated", message: "authentication is required" },
      });
    }
    const wrong = await get(served, "/control/v1/health", "nope");
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(fake.calls).toEqual([]);
  });

  it("refuses to be made without an authenticator", () => {
    const made = () => controlPlaneHttpListener(fake.app, {} as never);
    expect(made).toThrow(ConfigError.Option);
    expect(made).toThrow("[control.authenticator-required]");
  });

  it("a known caller gets 404 for a route that is not there and 405 for a method it does not take", async () => {
    expect((await get(served, "/control/v1/nothing", TOKENS.viewer)).status).toBe(404);
    expect((await get(served, "/control/v1/executions/a/b/c", TOKENS.viewer)).status).toBe(404);
    const posted = await fetch(`${served.origin}/control/v1/health`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${TOKENS.viewer}` },
    });
    expect(posted.status).toBe(405);
    expect(posted.headers.get("allow")).toBe("GET");
    expect(fake.calls).toEqual([]);
  });

  it("is 404 for a path that is not valid percent-encoding", async () => {
    expect((await get(served, "/control/v1/executions/%E0%A4%A", TOKENS.viewer)).status).toBe(404);
  });

  it("serves a base of its own", async () => {
    await served.stop();
    served = await serve(fake, { base: "/ops/control/" });
    expect((await get(served, "/ops/control/health", TOKENS.viewer)).status).toBe(200);
    expect((await get(served, "/control/v1/health", TOKENS.viewer)).status).toBe(404);
    expect(() =>
      controlPlaneHttpListener(fake.app, { authenticator: {} as never, base: "control" }),
    ).toThrow("[control.base-invalid]");
  });
});

describe("#1626: the actor the client expects", () => {
  it("a mismatch is 403 before anything runs; the principal's own id passes", async () => {
    const spoof = await get(served, "/control/v1/health", TOKENS.admin, {
      "x-agboss-expected-actor": "someone-else",
    });
    expect(spoof.status).toBe(403);
    expect(spoof.body.error).toEqual({
      code: "control.actor-mismatch",
      message: "authenticated principal does not match --actor",
    });
    expect(fake.calls).toEqual([]);
    const same = await get(served, "/control/v1/health", TOKENS.admin, {
      "x-agboss-expected-actor": "sre-alice",
    });
    expect(same.status).toBe(200);
  });
});

describe("#1626: a tenant id is a key's text", () => {
  it("is 400 for one that is none, before anything is asked or logged, even for a caller of every tenant", async () => {
    for (const tenantId of ["a%0Ab", "%20x", "x%20", "", "a%00b"])
      expect(
        (await get(served, `/control/v1/pauses?tenantId=${tenantId}`, TOKENS.admin)).body.error
          ?.code,
      ).toBe("control.query-invalid");
    expect(fake.calls).toEqual([]);
    expect((await get(served, "/control/v1/pauses?tenantId=ok-1", TOKENS.admin)).status).toBe(200);
  });
});

describe("#1626: health", () => {
  it("reads readiness by default and liveness when asked, for every role", async () => {
    for (const token of Object.values(TOKENS))
      expect((await get(served, "/control/v1/health", token)).status).toBe(200);
    await get(served, "/control/v1/health?probe=liveness", TOKENS.viewer);
    const methods = fake.calls.map((call) => call.method);
    expect(methods).toEqual([
      ...Object.values(TOKENS).map(() => "checkReadiness"),
      "checkLiveness",
    ]);
    expect(
      (await get(served, "/control/v1/health?probe=deep", TOKENS.viewer)).body.error?.code,
    ).toBe("control.query-invalid");
    expect((await get(served, "/control/v1/health?x=1", TOKENS.viewer)).status).toBe(400);
  });
});

describe("#1626: pauses", () => {
  it("lists a tenant's pauses without ids for a viewer, and refuses includePauseIds and pauseId without the capability", async () => {
    fake.outcomes.set("listPauses", { items: [], nextCursor: "c2" });
    const listed = await get(
      served,
      "/control/v1/pauses?tenantId=acme&status=pending&status=expired&limit=5",
      TOKENS.viewer,
    );
    expect(listed).toMatchObject({
      status: 200,
      body: { ok: true, data: { items: [], nextCursor: "c2" } },
    });
    expect(fake.calls).toEqual([
      {
        method: "listPauses",
        args: [{ tenantId: "acme", status: ["pending", "expired"], limit: 5 }],
      },
    ]);
    for (const query of ["includePauseIds=true", "pauseId=p1"]) {
      const refused = await get(served, `/control/v1/pauses?${query}`, TOKENS.viewer);
      expect(refused.status).toBe(403);
      expect(refused.body.error?.code).toBe("control.capability-forbidden");
    }
    expect(
      (await get(served, "/control/v1/pauses?includePauseIds=true", TOKENS.eraser)).status,
    ).toBe(403);
    expect(fake.calls).toHaveLength(1);
  });

  it("gives an operator and an admin the ids; includePauseIds=false is no capability", async () => {
    expect(
      (await get(served, "/control/v1/pauses?includePauseIds=true", TOKENS.operator)).status,
    ).toBe(200);
    expect(
      (await get(served, "/control/v1/pauses?includePauseIds=true&tenantId=x", TOKENS.admin))
        .status,
    ).toBe(200);
    expect(
      (await get(served, "/control/v1/pauses?includePauseIds=false", TOKENS.viewer)).status,
    ).toBe(200);
    expect(fake.calls[0]?.args).toEqual([{ includePauseIds: true, tenantId: "default" }]);
  });

  it("scopes by tenant: the default one is 'default', a tenant outside the caller's is 403, allTenants needs 'all'", async () => {
    expect((await get(served, "/control/v1/pauses", TOKENS.acme)).status).toBe(403);
    expect(
      (await get(served, "/control/v1/pauses?tenantId=other", TOKENS.acme)).body.error?.code,
    ).toBe("control.tenant-forbidden");
    expect((await get(served, "/control/v1/pauses?allTenants=true", TOKENS.acme)).status).toBe(403);
    expect((await get(served, "/control/v1/pauses?tenantId=acme", TOKENS.acme)).status).toBe(200);
    expect(fake.calls).toHaveLength(1);
    expect((await get(served, "/control/v1/pauses?allTenants=true", TOKENS.viewer)).status).toBe(
      200,
    );
    expect(fake.calls[1]?.args).toEqual([{ allTenants: true }]);
    expect(
      (await get(served, "/control/v1/pauses?allTenants=true&tenantId=a", TOKENS.viewer)).status,
    ).toBe(400);
    expect((await get(served, "/control/v1/pauses?allTenants=maybe", TOKENS.viewer)).status).toBe(
      400,
    );
    expect(
      (await get(served, "/control/v1/pauses?allTenants=false&tenantId=a", TOKENS.viewer)).status,
    ).toBe(200);
  });

  it("answers 400 for a parameter it does not know, a number that is not whole, a flag that is not a flag", async () => {
    for (const query of ["bogus=1", "limit=-1", "limit=1.5", "limit=x", "includePauseIds=yes"])
      expect(
        (await get(served, `/control/v1/pauses?${query}`, TOKENS.admin)).body.error?.code,
      ).toBe("control.query-invalid");
    expect(fake.calls).toEqual([]);
  });
});

describe("#1626: threads, holds and executions", () => {
  it("reads a thread's history in the caller's tenant", async () => {
    await get(served, "/control/v1/threads/t%2F1/history?tenantId=acme", TOKENS.acme);
    expect(fake.calls[0]).toEqual({
      method: "getStatusHistory",
      args: ["t/1", { tenantId: "acme" }],
    });
    expect(
      (await get(served, "/control/v1/threads/t1/history?tenantId=other", TOKENS.acme)).status,
    ).toBe(403);
    expect((await get(served, "/control/v1/threads/t1/history?x=1", TOKENS.acme)).status).toBe(400);
  });

  it("lists holds by their selection, in a scope", async () => {
    await get(
      served,
      "/control/v1/holds?reason=build-mismatch&heldByBuildId=b1&limit=3&cursor=c",
      TOKENS.viewer,
    );
    expect(fake.calls[0]).toEqual({
      method: "listHeld",
      args: [
        {
          reason: "build-mismatch",
          heldByBuildId: "b1",
          limit: 3,
          cursor: "c",
          tenantId: "default",
        },
      ],
    });
    expect((await get(served, "/control/v1/holds?tenantId=other", TOKENS.acme)).status).toBe(403);
  });

  it("lists executions, compact on request, in a scope", async () => {
    const record = {
      executionId: "e1",
      threadId: "t",
      tenantId: "acme",
      workflow: { name: "w", version: "1" },
      start: { name: "s" },
      status: "finished",
      startedAt: "2026-01-01T00:00:00.000Z",
      feedback: [],
      anomalies: [{ code: "a1" }],
      treeSummary: { totalUsd: 1, totalTokens: 2, activeDurationMs: 3 },
      secret: "payload",
    };
    fake.outcomes.set("listExecutions", { items: [record], nextCursor: "n" });
    const compact = await get(
      served,
      "/control/v1/executions?compact=true&workflow=w&status=finished&startedAfter=2026-01-01T00:00:00Z&tenantId=acme",
      TOKENS.acme,
    );
    expect(compact.body.data).toEqual({
      items: [
        {
          executionId: "e1",
          threadId: "t",
          tenantId: "acme",
          workflow: "w",
          workflowVersion: "1",
          start: "s",
          status: "finished",
          startedAt: "2026-01-01T00:00:00.000Z",
          totalUsd: 1,
          totalTokens: 2,
          activeDurationMs: 3,
          feedbackCount: 0,
          anomalyCodes: ["a1"],
        },
      ],
      nextCursor: "n",
    });
    expect(fake.calls[0]?.args).toEqual([
      {
        workflow: "w",
        status: ["finished"],
        startedAfter: "2026-01-01T00:00:00Z",
        tenantId: "acme",
      },
    ]);
    const full = await get(
      served,
      "/control/v1/executions?compact=false&tenantId=acme",
      TOKENS.acme,
    );
    expect((full.body.data as { items: object[] }).items[0]).toHaveProperty("secret", "payload");
  });

  it("lists one thread's executions in a single tenant, stripping owedEffectReports and refusing incompatible filters", async () => {
    const record = {
      executionId: "e1",
      threadId: "t-1",
      tenantId: "acme",
      workflow: { name: "w", version: "1" },
      start: { name: "s" },
      status: "finished",
      startedAt: "2026-01-01T00:00:00.000Z",
      feedback: [],
      anomalies: [],
      treeSummary: { totalUsd: 1, totalTokens: 2, activeDurationMs: 3 },
      owedEffectReports: [{ leaseExecutionId: "e1", token: 1, waitsFor: "w", effects: [] }],
      secret: "payload",
    };
    fake.outcomes.set("threadHistory", [record]);
    const full = await get(
      served,
      "/control/v1/executions?threadId=t-1&compact=false&tenantId=acme",
      TOKENS.acme,
    );
    expect(full.status).toBe(200);
    expect(full.body.data).toEqual({
      items: [expect.objectContaining({ executionId: "e1", secret: "payload" })],
    });
    expect((full.body.data as { items: object[] }).items[0]).not.toHaveProperty(
      "owedEffectReports",
    );
    expect(fake.calls[0]).toEqual({
      method: "history.findAllByTenantIdAndThreadId",
      args: ["acme", "t-1"],
    });

    const compact = await get(
      served,
      "/control/v1/executions?threadId=t-1&compact=true&allTenants=false&tenantId=acme",
      TOKENS.acme,
    );
    expect(compact.status).toBe(200);
    expect((compact.body.data as { items: Record<string, unknown>[] }).items[0]).toMatchObject({
      executionId: "e1",
      threadId: "t-1",
      workflow: "w",
    });
    expect((compact.body.data as { items: object[] }).items[0]).not.toHaveProperty("secret");

    for (const bad of [
      "threadId=t-1&allTenants=true",
      "threadId=t-1&allTenants=maybe",
      "threadId=t-1&workflow=w",
      "threadId=t-1&status=finished",
      "threadId=t-1&startedAfter=2026-01-01T00:00:00Z",
      "threadId=t-1&startedBefore=2026-01-01T00:00:00Z",
      "threadId=t-1&limit=0",
      "threadId=t-1&limit=1001",
      "threadId=t-1&cursor=not-a-cursor",
    ])
      expect((await get(served, `/control/v1/executions?${bad}`, TOKENS.viewer)).status, bad).toBe(
        400,
      );

    expect(
      (await get(served, "/control/v1/executions?threadId=t-1&tenantId=other", TOKENS.acme)).status,
    ).toBe(403);
    expect(fake.calls).toHaveLength(2);
  });

  it("pages one thread's executions with default 100, MAX_LIMIT 1000, and a sealed nextCursor bound to tenant and thread", async () => {
    const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
    const records = Array.from({ length: 105 }, (_, i) => ({
      executionId: `e-${String(i).padStart(3, "0")}`,
      threadId: "t-big",
      tenantId: "acme",
      workflow: { name: "w", version: "1" },
      start: { name: "s" },
      status: "finished",
      startedAt: new Date(baseMs + i * 1000).toISOString(),
      feedback: [],
      anomalies: [],
      treeSummary: { totalUsd: 0, totalTokens: 0, activeDurationMs: 0 },
    }));
    fake.outcomes.set("threadHistory", records);

    // default limit is 100
    const firstDefault = await get(
      served,
      "/control/v1/executions?threadId=t-big&tenantId=acme",
      TOKENS.acme,
    );
    expect(firstDefault.status).toBe(200);
    const firstData = firstDefault.body.data as {
      items: { executionId: string }[];
      nextCursor?: string;
    };
    expect(firstData.items).toHaveLength(100);
    expect(firstData.items[0]?.executionId).toBe("e-000");
    expect(firstData.items[99]?.executionId).toBe("e-099");
    expect(typeof firstData.nextCursor).toBe("string");

    // follow the sealed cursor to get the remaining 5 items
    const secondDefault = await get(
      served,
      `/control/v1/executions?threadId=t-big&tenantId=acme&cursor=${encodeURIComponent(firstData.nextCursor ?? "")}`,
      TOKENS.acme,
    );
    expect(secondDefault.status).toBe(200);
    const secondData = secondDefault.body.data as {
      items: { executionId: string }[];
      nextCursor?: string;
    };
    expect(secondData.items.map((r) => r.executionId)).toEqual([
      "e-100",
      "e-101",
      "e-102",
      "e-103",
      "e-104",
    ]);
    expect(secondData.nextCursor).toBeUndefined();

    // explicit limit works
    const small = await get(
      served,
      "/control/v1/executions?threadId=t-big&tenantId=acme&limit=2",
      TOKENS.acme,
    );
    const smallData = small.body.data as {
      items: { executionId: string }[];
      nextCursor?: string;
    };
    expect(smallData.items.map((r) => r.executionId)).toEqual(["e-000", "e-001"]);
    expect(typeof smallData.nextCursor).toBe("string");

    // cursor is sealed to both tenantId and threadId
    const beforeBadCursor = fake.calls.length;
    expect(
      (
        await get(
          served,
          `/control/v1/executions?threadId=t-other&tenantId=acme&cursor=${encodeURIComponent(smallData.nextCursor ?? "")}`,
          TOKENS.acme,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await get(
          served,
          `/control/v1/executions?threadId=t-big&tenantId=default&cursor=${encodeURIComponent(smallData.nextCursor ?? "")}`,
          TOKENS.viewer,
        )
      ).status,
    ).toBe(400);
    expect(fake.calls).toHaveLength(beforeBadCursor);
  });

  it("reads expectations in a window, for one tenant or every tenant", async () => {
    await get(
      served,
      "/control/v1/executions/stats?window=2d&maxSamples=50&build=all&tenantId=acme",
      TOKENS.acme,
    );
    await get(served, "/control/v1/executions/stats?allTenants=true", TOKENS.viewer);
    expect(fake.calls.map((call) => call.args)).toEqual([
      [{ maxSamples: 50, build: "all", windowMs: 172_800_000, tenantId: "acme" }],
      [{}],
    ]);
    for (const window of ["2", "d", "2w", "-1d"])
      expect(
        (await get(served, `/control/v1/executions/stats?window=${window}`, TOKENS.viewer)).status,
      ).toBe(400);
    expect(
      (await get(served, "/control/v1/executions/stats?allTenants=true", TOKENS.acme)).status,
    ).toBe(403);
  });

  it("expectations are one instance's: the answer says which, since when it runs and what period was read", async () => {
    fake.outcomes.set("executionExpectations", [{ workflow: "w" }]);
    const now = fake.clock.now().getTime();
    const answer = await get(served, "/control/v1/executions/stats?window=2d", TOKENS.viewer);
    expect(answer.body.data).toEqual({
      instanceId: "i-1",
      startedAt: new Date(now - 60_000).toISOString(),
      window: { from: new Date(now - 172_800_000).toISOString(), to: new Date(now).toISOString() },
      stats: [{ workflow: "w" }],
    });
    for (const [query, from] of [
      ["", now - 7 * 86_400_000],
      ["?window=999999999d", 0],
    ] as const)
      expect(
        (await get(served, `/control/v1/executions/stats${query}`, TOKENS.viewer)).body.data,
      ).toMatchObject({ window: { from: new Date(Math.max(0, from)).toISOString() } });
  });

  it("reads the pending outbound calls of one tenant", async () => {
    await get(
      served,
      "/control/v1/executions/pending-outbound?tenantId=acme&limit=7&after=x",
      TOKENS.acme,
    );
    expect(fake.calls[0]).toEqual({
      method: "pendingOutboundCallsOf",
      args: [{ limit: 7, after: "x", tenantId: "acme" }],
    });
    expect(
      (await get(served, "/control/v1/executions/pending-outbound?tenantId=o", TOKENS.acme)).status,
    ).toBe(403);
  });

  it("reads an execution, its audit log and its outbound calls; an absent one is 404 and another tenant's is 403", async () => {
    fake.outcomes.set("getExecution", { executionId: "e1" });
    expect(
      (await get(served, "/control/v1/executions/e1?tenantId=acme", TOKENS.acme)).body.data,
    ).toEqual({ executionId: "e1" });
    await get(served, "/control/v1/executions/e1/audit?tenantId=acme", TOKENS.acme);
    await get(served, "/control/v1/executions/e1/outbound?tenantId=acme", TOKENS.acme);
    expect(fake.calls.map((call) => [call.method, call.args])).toEqual([
      ["getExecution", ["e1", { tenantId: "acme" }]],
      ["auditLogOf", [{ tenantId: "acme", rootExecutionId: "e1" }]],
      ["outboundCallsOf", [{ tenantId: "acme", rootExecutionId: "e1" }]],
    ]);
    fake.outcomes.set("getExecution", undefined);
    const absent = await get(served, "/control/v1/executions/gone?tenantId=acme", TOKENS.acme);
    expect(absent).toMatchObject({ status: 404, body: { error: { code: "records.not-found" } } });
    expect((await get(served, "/control/v1/executions/e1?tenantId=o", TOKENS.acme)).status).toBe(
      403,
    );
    expect(
      (await get(served, "/control/v1/executions/e1/audit?tenantId=o", TOKENS.acme)).status,
    ).toBe(403);
    expect(
      (await get(served, "/control/v1/executions/e1/outbound?tenantId=o", TOKENS.acme)).status,
    ).toBe(403);
  });

  it("hands the stream to the SSE writer in the caller's tenant, with its cursor", async () => {
    writeSse.mockImplementation(
      (_app, _id, _req, res: { writeHead: (n: number) => { end: (s: string) => void } }) => {
        res.writeHead(200).end("{}");
        return Promise.resolve();
      },
    );
    await get(
      served,
      "/control/v1/executions/e1/stream?tenantId=acme&afterSequence=4",
      TOKENS.acme,
    );
    expect(writeSse).toHaveBeenCalledTimes(1);
    expect(writeSse.mock.calls[0]?.[1]).toBe("e1");
    expect(writeSse.mock.calls[0]?.[4]).toEqual({
      tenantId: "acme",
      view: "operator",
      afterSequence: 4,
    });
    await get(served, "/control/v1/executions/e1/stream?tenantId=acme", TOKENS.acme);
    expect(writeSse.mock.calls[1]?.[4]).toEqual({ tenantId: "acme", view: "operator" });
    expect(
      (await get(served, "/control/v1/executions/e1/stream?tenantId=o", TOKENS.acme)).status,
    ).toBe(403);
    expect(writeSse).toHaveBeenCalledTimes(2);
  });

  it("exports the snapshots only to a caller of every tenant", async () => {
    expect((await get(served, "/control/v1/snapshots", TOKENS.acme)).status).toBe(403);
    expect((await get(served, "/control/v1/snapshots?x=1", TOKENS.viewer)).status).toBe(400);
    expect((await get(served, "/control/v1/snapshots", TOKENS.eraser)).status).toBe(200);
    expect(fake.calls.map((call) => call.method)).toEqual(["exportLiveSnapshots"]);
  });
});

describe("#1626: what goes wrong", () => {
  it("answers a request the application refuses 400, and any other failure 500 with no text of it, told to the host", async () => {
    const told: unknown[] = [];
    await served.stop();
    served = await serve(fake, { onError: (error) => told.push(error) });
    fake.outcomes.set(
      "listPauses",
      new ValidationError.DtoInvalid({ message: "limit 0", dto: "PausesQuery", issues: [] }),
    );
    const invalid = await get(served, "/control/v1/pauses", TOKENS.admin);
    expect(invalid).toMatchObject({
      status: 400,
      body: { error: { code: "control.request-invalid", message: "the request is not valid" } },
    });
    fake.outcomes.set(
      "listPauses",
      new ValidationError.TenantRequired({ operation: "listPauses", help: "x" }),
    );
    expect((await get(served, "/control/v1/pauses", TOKENS.admin)).body.error).toEqual({
      code: "validation.tenant-required",
      message: "the application needs a tenantId: name one",
    });
    expect(told).toEqual([]);
    fake.lines.length = 0; // the start's warnings
    fake.outcomes.set("listPauses", new Error("password=hunter2 at db.internal:5432"));
    const failed = await get(served, "/control/v1/pauses", TOKENS.admin);
    expect(failed).toMatchObject({
      status: 500,
      body: { error: { code: "control.failed", message: "the request failed" } },
    });
    expect(JSON.stringify(failed.body)).not.toContain("hunter2");
    expect(told).toHaveLength(1);
    expect(fake.lines.map((line) => [line.level, line.code])).toEqual([
      ["error", "control.failed"],
    ]);
    expect(JSON.stringify(fake.lines)).not.toContain("hunter2");
  });

  it("a host's onError that throws changes nothing", async () => {
    await served.stop();
    served = await serve(fake, {
      onError: () => {
        throw new Error("hook");
      },
    });
    fake.outcomes.set("listPauses", new Error("x"));
    expect((await get(served, "/control/v1/pauses", TOKENS.admin)).status).toBe(500);
  });
});
