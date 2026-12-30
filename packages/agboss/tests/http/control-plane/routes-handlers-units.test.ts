/** Focused unit tests for control-plane route handlers, boundaries, and exact refusal messages (#1626, #1664, #1665). */
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { AnyTenantApp } from "../../../src/app/types.js";
import type { ExperimentRecord } from "../../../src/experiments/record.js";
import { ExperimentMode } from "../../../src/experiments/types.js";
import { ApplicationContext } from "../../../src/flow/context/application-context.js";
import { INSTANT_FORM } from "../../../src/http/control-plane/instant.js";
import { ERASE_ROUTES } from "../../../src/http/control-plane/routes-erase.js";
import { EXECUTION_CHANGE_ROUTES } from "../../../src/http/control-plane/routes-executions-change.js";
import {
  authorizeExperimentCreate,
  EXPERIMENT_ROUTES,
  experimentNotFound,
} from "../../../src/http/control-plane/routes-experiments.js";
import { EXPERIMENT_CHANGE_ROUTES } from "../../../src/http/control-plane/routes-experiments-change.js";
import { HOLD_ROUTES } from "../../../src/http/control-plane/routes-holds.js";
import { PAUSE_ROUTES } from "../../../src/http/control-plane/routes-pauses.js";
import { READ_ROUTES } from "../../../src/http/control-plane/routes-read.js";
import { REFLECTION_ROUTES } from "../../../src/http/control-plane/routes-reflection.js";
import { REFLECTION_CHANGE_ROUTES } from "../../../src/http/control-plane/routes-reflection-change.js";
import { SCHEDULE_ROUTES } from "../../../src/http/control-plane/routes-schedules.js";
import { THREAD_ROUTES } from "../../../src/http/control-plane/routes-threads.js";
import type {
  ChangeRoute,
  ReadRoute,
  Route,
  RouteContext,
} from "../../../src/http/control-plane/route-types.js";
import type { ControlPlanePrincipal } from "../../../src/http/control-plane/types.js";
import { markKeepsNoRecords } from "../../../src/infrastructure/execution-history-export.js";
import { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { ExperimentRepository } from "../../../src/infrastructure/experiment.repository.js";
import { workDays, workHours, workMin } from "../../../src/units/index.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { asFixture } from "../../helpers/as-fixture.js";

const ADMIN: ControlPlanePrincipal = {
  actor: { id: "alice" },
  roles: new Set(["admin"]),
  grants: new Set(),
  allowedTenants: "all",
};

const ACME_OPERATOR: ControlPlanePrincipal = {
  actor: { id: "olga" },
  roles: new Set(["operator"]),
  grants: new Set(),
  allowedTenants: new Set(["acme"]),
};

const ACME_ERASER: ControlPlanePrincipal = {
  actor: { id: "eli" },
  roles: new Set(["eraser"]),
  grants: new Set(),
  allowedTenants: new Set(["acme"]),
};

const jsonReq = (body?: unknown): IncomingMessage => {
  const payload = body === undefined ? "" : JSON.stringify(body);
  const req = Object.assign(Readable.from(payload === "" ? [] : [Buffer.from(payload)]), {
    headers: payload === "" ? {} : { "content-type": "application/json" },
    socket: new Socket(),
  });
  return asFixture<IncomingMessage>(req);
};

const BASE_CONTEXT = (): Omit<RouteContext, "req" | "res"> => ({
  app: asFixture<AnyTenantApp>({}),
  principal: ADMIN,
  params: {},
  query: new URLSearchParams(),
  maxBody: 1024 * 64,
  scoringLimits: {},
  clock: new VirtualClock(new Date("2026-01-01T00:00:00.000Z")),
});

const ctx = (overrides: Partial<RouteContext> & { body?: unknown } = {}): RouteContext => {
  const req = overrides.req ?? jsonReq(overrides.body);
  const res = overrides.res ?? new ServerResponse(req);
  const { body: _body, ...rest } = overrides;
  return { ...BASE_CONTEXT(), ...rest, req, res };
};

const readOf = (routes: readonly Route[], path: string): ReadRoute => {
  const found = routes.find((r): r is ReadRoute => r.method === "GET" && r.path === path);
  if (found === undefined) throw new Error(`missing GET ${path}`);
  return found;
};

const changeOfRoute = (routes: readonly Route[], path: string): ChangeRoute => {
  const found = routes.find((r): r is ChangeRoute => r.method === "POST" && r.path === path);
  if (found === undefined) throw new Error(`missing POST ${path}`);
  return found;
};

const makeExperiment = (extra: Partial<ExperimentRecord> = {}): ExperimentRecord =>
  asFixture<ExperimentRecord>({
    experimentId: "exp-1",
    name: "exp",
    workflow: "wf",
    tenantScope: "acme",
    mode: ExperimentMode.ProfileSplit,
    stickyBy: "thread",
    control: { profile: "a" },
    variants: [],
    salt: "secret-salt",
    slotMap: ["control"],
    status: "active",
    version: 1,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...extra,
  });

describe("hold, pause, schedule, and thread routes", () => {
  it("reports exact hold selection message and wires lift/cancel", async () => {
    const lift = changeOfRoute(HOLD_ROUTES, "/holds/lift");
    const cancel = changeOfRoute(HOLD_ROUTES, "/holds/cancel");
    await expect(lift.plan(ctx({ body: { tenantId: "acme" } }))).rejects.toMatchObject({
      message: "name what to select, or all: true for every held execution, one of them",
    });

    const liftHold = vi.fn(() => Promise.resolve({ matched: 2, changed: 1 }));
    const cancelHeld = vi.fn(() => Promise.resolve({ matched: 1, changed: 1 }));
    const app = asFixture<AnyTenantApp>({ liftHold, cancelHeld });
    const l = await lift.plan(ctx({ app, body: { tenantId: "acme", all: true } }));
    expect(l.result?.()).toStrictEqual({});
    await l.run();
    expect(liftHold).toHaveBeenCalledTimes(1);
    expect(l.result?.()).toStrictEqual({ matched: 2, changed: 1 });

    const c = await cancel.plan(ctx({ app, body: { tenantId: "acme", threadId: "t-1" } }));
    await c.run();
    expect(cancelHeld).toHaveBeenCalledTimes(1);
  });

  it("validates pause answer, reassign assignees, and timeout deadlines", async () => {
    const answer = changeOfRoute(PAUSE_ROUTES, "/pauses/:pauseId/answer");
    const reassign = changeOfRoute(PAUSE_ROUTES, "/pauses/:pauseId/reassign");
    const timeout = changeOfRoute(PAUSE_ROUTES, "/pauses/:pauseId/timeout");

    await expect(
      answer.plan(ctx({ params: { pauseId: "p-1" }, body: { tenantId: "acme" } })),
    ).rejects.toMatchObject({ message: "name a decision or a reply, one of them" });

    await expect(
      reassign.plan(
        ctx({
          params: { pauseId: "p-1" },
          body: { tenantId: "acme", assignees: ["alice", 42] },
        }),
      ),
    ).rejects.toMatchObject({ message: 'assignees is a list of text and { "group": text }' });

    await expect(
      reassign.plan(
        ctx({
          params: { pauseId: "p-1" },
          body: { tenantId: "acme", assignees: [null] },
        }),
      ),
    ).rejects.toMatchObject({ message: 'assignees is a list of text and { "group": text }' });

    await expect(
      timeout.plan(ctx({ params: { pauseId: "p-1" }, body: { tenantId: "acme" } })),
    ).rejects.toMatchObject({ message: "name a timeout, or clear: true, one of them" });

    const setPauseTimeout = vi.fn(() => Promise.resolve({ ok: true }));
    const app = asFixture<AnyTenantApp>({ setPauseTimeout });
    const nonePlan = await timeout.plan(
      ctx({ app, params: { pauseId: "p-1" }, body: { tenantId: "acme", timeout: "none" } }),
    );
    await nonePlan.run();
    expect(setPauseTimeout).toHaveBeenCalledWith(
      expect.objectContaining({ pauseId: "p-1", timeout: "none" }),
      expect.anything(),
    );

    const numPlan = await timeout.plan(
      ctx({ app, params: { pauseId: "p-1" }, body: { tenantId: "acme", timeout: 5000 } }),
    );
    await numPlan.run();
    expect(setPauseTimeout).toHaveBeenLastCalledWith(
      expect.objectContaining({ pauseId: "p-1", timeout: 5000 }),
      expect.anything(),
    );

    const reassignPause = vi.fn(() => Promise.resolve({ ok: true }));
    const reassignApp = asFixture<AnyTenantApp>({ reassignPause });
    await expect(
      reassign.plan(
        ctx({
          app: reassignApp,
          params: { pauseId: "p-1" },
          body: {
            tenantId: "acme",
            assignees: [Object.assign(() => undefined, { group: "g" })],
          },
        }),
      ),
    ).rejects.toMatchObject({ message: 'assignees is a list of text and { "group": text }' });
    const rPlan = await reassign.plan(
      ctx({
        app: reassignApp,
        params: { pauseId: "p-1" },
        body: { tenantId: "acme" },
      }),
    );
    await rPlan.run();
    expect(rPlan.target).not.toHaveProperty("assigneeGroups");
  });

  it("#1609: takes working time for a deadline, validated, and nothing that merely resembles it", async () => {
    const reassign = changeOfRoute(PAUSE_ROUTES, "/pauses/:pauseId/reassign");
    const timeout = changeOfRoute(PAUSE_ROUTES, "/pauses/:pauseId/timeout");
    const reassignPause = vi.fn(() => Promise.resolve({ ok: true }));
    const setPauseTimeout = vi.fn(() => Promise.resolve({ ok: true }));
    const app = asFixture<AnyTenantApp>({ reassignPause, setPauseTimeout });
    const planned = (route: typeof timeout, sent: unknown) =>
      route.plan(
        ctx({ app, params: { pauseId: "p-1" }, body: { tenantId: "acme", timeout: sent } }),
      );

    for (const duration of [workDays(2), workMin(30), workHours(8)]) {
      const wire: unknown = JSON.parse(JSON.stringify(duration));
      for (const [route, made] of [
        [timeout, setPauseTimeout],
        [reassign, reassignPause],
      ] as const) {
        await (await planned(route, wire)).run();
        expect(made).toHaveBeenLastCalledWith(
          expect.objectContaining({ timeout: duration }),
          expect.anything(),
        );
      }
    }

    await expect(planned(timeout, { unit: "weeks", amount: 1 })).rejects.toThrow(
      'timeout is a whole number of milliseconds, or { "unit": "ms" | "days", "amount": a number above 0 }',
    );
    for (const sent of [
      { unit: "weeks", amount: 1 },
      { unit: "days", amount: 0 },
      { unit: "ms", amount: "5" },
      { unit: "ms" },
      { unit: "ms", amount: 5, extra: true },
      [],
      null,
      "2wd",
    ])
      for (const route of [timeout, reassign])
        await expect(planned(route, sent)).rejects.toMatchObject({
          code: "control.body-invalid",
        });
  });

  it("checks schedule key validation and dryRun flag", async () => {
    const trigger = changeOfRoute(SCHEDULE_ROUTES, "/schedules/:name/trigger");
    await expect(
      trigger.plan(
        ctx({
          params: { name: "daily" },
          body: { tenantId: "acme", idempotencyKey: " bad" },
        }),
      ),
    ).rejects.toMatchObject({ message: "idempotencyKey is not a valid key" });

    const schedApp = asFixture<AnyTenantApp>({
      listSchedules: () => Promise.resolve([{ name: "daily", tenantId: "acme", enabled: true }]),
    });
    const dryPlan = await trigger.plan(
      ctx({ app: schedApp, params: { name: "daily" }, body: { tenantId: "acme", dryRun: true } }),
    );
    expect(dryPlan.isDryRun).toBe(true);
    const livePlan = await trigger.plan(
      ctx({ app: schedApp, params: { name: "daily" }, body: { tenantId: "acme", dryRun: false } }),
    );
    expect(livePlan.isDryRun).toBe(false);
  });

  it("handles thread routes without noteTarget and restricts mode to stop", async () => {
    const cancel = changeOfRoute(THREAD_ROUTES, "/threads/:threadId/cancel");
    const stop = changeOfRoute(THREAD_ROUTES, "/threads/:threadId/stop");
    await expect(
      cancel.plan(
        ctx({
          params: { threadId: "t-1" },
          body: { tenantId: "acme", "Stryker was here": 1 },
        }),
      ),
    ).rejects.toMatchObject({ code: "control.body-invalid" });
    await expect(
      cancel.plan(
        ctx({
          params: { threadId: "t-1" },
          body: { tenantId: "acme", mode: "after-step" },
        }),
      ),
    ).rejects.toMatchObject({ code: "control.body-invalid" });

    const cancelFn = vi.fn(() => Promise.resolve({ ok: true }));
    const stopFn = vi.fn(() => Promise.resolve({ ok: true }));
    const app = asFixture<AnyTenantApp>({ cancel: cancelFn, stop: stopFn });
    const cPlan = await cancel.plan(
      ctx({ app, params: { threadId: "t-1" }, body: { tenantId: "acme", anyOwner: true } }),
    );
    expect(cPlan.target).toStrictEqual({ threadId: "t-1", anyOwner: true });
    await cPlan.run();
    expect(cancelFn).toHaveBeenCalledTimes(1);

    const sPlan = await stop.plan(
      ctx({ app, params: { threadId: "t-1" }, body: { tenantId: "acme", mode: "after-step" } }),
    );
    expect(sPlan.target).toStrictEqual({ threadId: "t-1", mode: "after-step" });
    await sPlan.run();
    expect(stopFn).toHaveBeenCalledTimes(1);
  });
});

describe("reflection routes", () => {
  it("validates score-sample inputs, reports metrics, and aborts when response is already destroyed", async () => {
    const score = changeOfRoute(REFLECTION_CHANGE_ROUTES, "/reflections/score-sample");
    await expect(score.plan(ctx({ body: { tenantId: "acme" } }))).rejects.toMatchObject({
      message: "workflow names the workflow to score",
    });
    await expect(
      score.plan(ctx({ body: { tenantId: "acme", workflow: "wf", maxTokens: 0 } })),
    ).rejects.toMatchObject({ message: "maxTokens is a whole number above 0" });
    await expect(
      score.plan(ctx({ body: { tenantId: "acme", workflow: "wf" } })),
    ).rejects.toMatchObject({
      message: "maxSpendUsd limits what the judges may spend: name it, in USD",
    });
    await expect(
      score.plan(
        ctx({
          body: { tenantId: "acme", workflow: "wf", maxSpendUsd: 1, since: "not-a-date" },
        }),
      ),
    ).rejects.toMatchObject({ message: `since is ${INSTANT_FORM}` });

    let seenSignal: AbortSignal | undefined;
    const scoreSample = vi.fn(({ signal }: { signal: AbortSignal }) => {
      seenSignal = signal;
      return Promise.resolve({ passed: 2, failed: 1, spentUsd: 0.5, spentTokens: 100 });
    });
    const req = jsonReq({ tenantId: "acme", workflow: "wf", maxSpendUsd: 1 });
    const res = new ServerResponse(req);
    res.destroy();
    const planned = await score.plan(
      ctx({ app: asFixture<AnyTenantApp>({ reflection: { scoreSample } }), req, res }),
    );
    expect(planned.target).toStrictEqual({ workflow: "wf" });
    expect(planned.result?.()).toStrictEqual({});
    await planned.run();
    expect(seenSignal?.aborted).toBe(true);
    expect(planned.result?.()).toStrictEqual({ scored: 3, spentUsd: 0.5, spentTokens: 100 });
  });

  it("validates reflection read window, bucket, limit boundaries, and missing sample message", async () => {
    const summary = readOf(REFLECTION_ROUTES, "/reflections/summary");
    const anomalies = readOf(REFLECTION_ROUTES, "/reflections/anomalies");
    const sample = readOf(REFLECTION_ROUTES, "/reflections/samples/:executionId");

    expect(() =>
      summary.handle(
        ctx({
          query: new URLSearchParams("tenantId=acme&since=not-a-date"),
        }),
      ),
    ).toThrow(new RegExp(`^since is ${INSTANT_FORM}$`));
    expect(() =>
      summary.handle(
        ctx({
          query: new URLSearchParams(
            "tenantId=acme&since=2026-01-02T00:00:00.000Z&until=2026-01-01T00:00:00.000Z",
          ),
        }),
      ),
    ).toThrow("until is after since");

    const summarize = vi.fn((_query: Record<string, unknown>) => Promise.resolve({}));
    const listAnomalies = vi.fn(() => Promise.resolve([]));
    const getSample = vi.fn(() => Promise.resolve(undefined));
    const app = asFixture<AnyTenantApp>({
      reflection: { summarize, listAnomalies, getSample },
    });

    await summary.handle(ctx({ app, query: new URLSearchParams("tenantId=acme") }));
    expect(summarize).toHaveBeenCalledWith(
      expect.objectContaining({
        sinceMs: new Date("2026-01-01T00:00:00.000Z").getTime() - 7 * 86_400_000,
      }),
    );
    expect(summarize.mock.calls[0]?.[0]).not.toHaveProperty("untilMs");

    expect(() =>
      anomalies.handle(ctx({ app, query: new URLSearchParams("tenantId=acme&bucket=nope") })),
    ).toThrow(
      "bucket is one of judge-human-disagreement, negative-feedback, tool-approval-intervention, tool-spin, cycle-saturation, incident-or-abandoned-pause",
    );
    expect(() =>
      anomalies.handle(ctx({ app, query: new URLSearchParams("tenantId=acme&limit=0") })),
    ).toThrow("limit is a whole number from 1 to 1000");
    await anomalies.handle(ctx({ app, query: new URLSearchParams("tenantId=acme&limit=1") }));
    expect(listAnomalies).toHaveBeenCalledWith(expect.objectContaining({ limit: 1 }));

    await expect(
      sample.handle(
        ctx({ app, params: { executionId: "ex-1" }, query: new URLSearchParams("tenantId=acme") }),
      ),
    ).rejects.toMatchObject({
      status: 404,
      code: "records.not-found",
      message: "no sample of this execution is kept",
    });
  });
});

describe("erase, execution-change, and read routes", () => {
  it("validates erase selections, actor options, dryRun stream error facts, and unknown job message", async () => {
    const start = changeOfRoute(ERASE_ROUTES, "/erase");
    const report = readOf(ERASE_ROUTES, "/erase/:jobId");
    const cancel = changeOfRoute(ERASE_ROUTES, "/erase/:jobId/cancel");

    await expect(
      start.plan(ctx({ principal: ACME_ERASER, body: { selection: "x" } })),
    ).rejects.toMatchObject({
      message: "selection is an object",
    });
    await expect(
      start.plan(
        ctx({ principal: ACME_ERASER, body: { selection: { tenantId: "acme", extra: 1 } } }),
      ),
    ).rejects.toMatchObject({ message: "selection names a field this route does not take" });
    await expect(
      start.plan(ctx({ principal: ACME_ERASER, body: { selection: { ownerId: "o" } } })),
    ).rejects.toMatchObject({ message: "selection.tenantId is required" });
    await expect(
      start.plan(ctx({ principal: ACME_ERASER, body: { selection: { tenantId: "acme" } } })),
    ).rejects.toMatchObject({
      message:
        "name an ownerId, a threadId or an actorId in the selection, or wholeTenant: true, one of them",
    });
    await expect(
      start.plan(
        ctx({
          principal: ACME_ERASER,
          body: { selection: { tenantId: "acme", ownerId: "o" }, anonymiseOrgId: true },
        }),
      ),
    ).rejects.toMatchObject({
      message: "anonymiseOrgId and reassignOpenPausesTo need an actorId in the selection",
    });

    const app = asFixture<AnyTenantApp>({
      erasureStatus: vi.fn(() =>
        Promise.resolve({ selector: { tenantId: "acme" }, status: "completed" }),
      ),
      cancelErasure: vi.fn(() =>
        Promise.resolve({ selector: { tenantId: "acme" }, status: "cancelled" }),
      ),
    });
    const unknownApp = asFixture<AnyTenantApp>({ erasureStatus: () => Promise.resolve(undefined) });
    await expect(
      report.handle(ctx({ app: unknownApp, principal: ACME_ERASER, params: { jobId: "j-1" } })),
    ).rejects.toMatchObject({
      status: 404,
      code: "erase.unknown-job",
      message: "no erasure job has this id",
    });
    await expect(
      cancel.plan(
        ctx({
          app,
          principal: ACME_ERASER,
          params: { jobId: "j-1" },
          body: { "Stryker was here": 1 },
        }),
      ),
    ).rejects.toMatchObject({ code: "control.body-invalid" });
    await expect(
      cancel.plan(
        ctx({
          app,
          principal: ACME_ERASER,
          params: { jobId: "j-1" },
          body: { unexpected: true },
        }),
      ),
    ).rejects.toMatchObject({ code: "control.body-invalid" });

    const req = jsonReq({
      selection: { tenantId: "acme", ownerId: "o" },
      dryRun: true,
      streamProvenance: true,
    });
    const res = new ServerResponse(req);
    const chunks: string[] = [];
    res.write = (chunk: string | Uint8Array) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      return true;
    };
    const streamApp = asFixture<AnyTenantApp>({
      eraseData: async (
        _sel: unknown,
        opts: { provenanceManifest?: (entry: unknown) => Promise<void> },
      ) => {
        await opts.provenanceManifest?.({ kind: "execution", tenantId: "acme", id: "e-1" });
        throw new Error("boom");
      },
    });
    const planned = await start.plan(ctx({ app: streamApp, principal: ACME_ERASER, req, res }));
    await planned.run();
    const lines = chunks.join("").trim().split("\n");
    const last = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
    expect(last).not.toHaveProperty("mayHaveRun");

    const whole = await start.plan(
      ctx({
        app: streamApp,
        principal: ACME_ERASER,
        body: { selection: { tenantId: "acme" }, wholeTenant: true },
      }),
    );
    expect(whole).not.toHaveProperty("forgets");
  });

  it("validates export dates, tenant requirement, includeRunning, and activateBuild permissions", async () => {
    const exp = changeOfRoute(EXECUTION_CHANGE_ROUTES, "/executions/export");
    const activate = changeOfRoute(EXECUTION_CHANGE_ROUTES, "/snapshots/activate");

    await expect(exp.plan(ctx({ body: {} }))).rejects.toMatchObject({
      message: "name a tenantId, or allTenants: true",
    });
    await expect(exp.plan(ctx({ body: { tenantId: "acme", since: "bad" } }))).rejects.toMatchObject(
      { message: `since is ${INSTANT_FORM}` },
    );

    const queryFn = vi.fn((_q: Record<string, unknown>) => Promise.resolve({ items: [] }));
    const app = asFixture<AnyTenantApp>({
      resolve: (token: unknown) => {
        if (token === ExecutionHistoryRepository) return { query: queryFn };
        if (token === ApplicationContext) return { retention: { executionRecords: 1000 } };
        throw new Error("unexpected token");
      },
    });
    const req = jsonReq({ tenantId: "acme", includeRunning: true });
    const res = new ServerResponse(req);
    const planned = await exp.plan(ctx({ app, req, res }));
    expect(planned.target).toStrictEqual({});
    await planned.run();
    expect(queryFn).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "acme",
        from: new Date("1970-01-01T00:00:00.000Z"),
        to: new Date("9999-12-31T23:59:59.999Z"),
      }),
    );
    expect(queryFn.mock.calls[0]?.[0]).not.toHaveProperty("status");

    const allReq = jsonReq({ allTenants: true });
    const allRes = new ServerResponse(allReq);
    const allPlanned = await exp.plan(ctx({ app, req: allReq, res: allRes }));
    await allPlanned.run();
    expect(queryFn).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: undefined }));
    expect(queryFn.mock.calls[1]?.[0]).toHaveProperty("status");

    await expect(
      activate.plan(ctx({ principal: ACME_OPERATOR, body: { buildId: "b-1" } })),
    ).rejects.toMatchObject({ code: "control.tenant-forbidden" });
    await expect(activate.plan(ctx({ body: {} }))).rejects.toMatchObject({
      message: "buildId is required",
    });
  });

  it("validates read route health probe, stats window regex, holds, audit, outbound, and missing record", async () => {
    const health = readOf(READ_ROUTES, "/health");
    const stats = readOf(READ_ROUTES, "/executions/stats");
    const record = readOf(READ_ROUTES, "/executions/:id");
    const holds = readOf(READ_ROUTES, "/holds");
    const audit = readOf(READ_ROUTES, "/executions/:id/audit");
    const outbound = readOf(READ_ROUTES, "/executions/:id/outbound");

    await expect(
      health.handle(ctx({ query: new URLSearchParams("probe=bad") })),
    ).rejects.toMatchObject({ message: "probe is readiness or liveness" });

    const executionExpectations = vi.fn((_q: Record<string, unknown>) =>
      Promise.resolve([{ workflow: "wf" }]),
    );
    const listHeld = vi.fn(() => Promise.resolve({ items: [] }));
    const auditLogOf = vi.fn(() => Promise.resolve([]));
    const outboundCallsOf = vi.fn(() => Promise.resolve([]));
    const getExecution = vi.fn(() => Promise.resolve(undefined));
    const appCtx = { instanceId: "i-1", startedAt: new Date("2026-01-01T00:00:00.000Z") };
    const noRecordsCtx = { instanceId: "i-1", startedAt: new Date("2026-01-01T00:00:00.000Z") };
    markKeepsNoRecords(noRecordsCtx);
    const app = asFixture<AnyTenantApp>({
      executionExpectations,
      listHeld,
      auditLogOf,
      outboundCallsOf,
      getExecution,
      resolve: (token: unknown) => {
        if (token === ApplicationContext) return appCtx;
        throw new Error("unexpected token");
      },
    });
    const noRecordsApp = asFixture<AnyTenantApp>({
      executionExpectations,
      resolve: (token: unknown) => {
        if (token === ApplicationContext) return noRecordsCtx;
        throw new Error("unexpected token");
      },
    });

    for (const bad of ["x7d", "7dx", "abms"]) {
      await expect(
        stats.handle(ctx({ app, query: new URLSearchParams(`tenantId=acme&window=${bad}`) })),
      ).rejects.toMatchObject({
        code: "control.query-invalid",
        message: "window is a number and ms, s, m, h or d",
      });
    }
    await stats.handle(
      ctx({ app: noRecordsApp, query: new URLSearchParams("tenantId=acme&window=10ms") }),
    );
    expect(executionExpectations).toHaveBeenCalledWith(expect.objectContaining({ windowMs: 10 }));
    await stats.handle(ctx({ app, query: new URLSearchParams("tenantId=acme") }));
    expect(executionExpectations.mock.calls[1]?.[0]).not.toHaveProperty("windowMs");

    await expect(
      record.handle(
        ctx({ app, params: { id: "ex-1" }, query: new URLSearchParams("tenantId=acme") }),
      ),
    ).rejects.toMatchObject({
      status: 404,
      code: "records.not-found",
      message: "no kept execution has this id",
    });

    await holds.handle(ctx({ app, query: new URLSearchParams("tenantId=acme") }));
    expect(listHeld).toHaveBeenCalledTimes(1);
    await audit.handle(
      ctx({ app, params: { id: "ex-1" }, query: new URLSearchParams("tenantId=acme") }),
    );
    expect(auditLogOf).toHaveBeenCalledWith({ tenantId: "acme", rootExecutionId: "ex-1" });
    await outbound.handle(
      ctx({ app, params: { id: "ex-1" }, query: new URLSearchParams("tenantId=acme") }),
    );
    expect(outboundCallsOf).toHaveBeenCalledWith({ tenantId: "acme", rootExecutionId: "ex-1" });
  });
});

describe("experiment routes", () => {
  it("authorizes create, enforces status/limit/variant messages, and pages past wildcard records", async () => {
    const list = readOf(EXPERIMENT_ROUTES, "/experiments");
    const gate = readOf(EXPERIMENT_ROUTES, "/experiments/:experimentId/gate");

    expect(() => {
      authorizeExperimentCreate(ctx({ principal: ACME_OPERATOR }), {
        mode: ExperimentMode.ProfileSplit,
        tenantScope: "*",
      });
    }).toThrow(expect.objectContaining({ code: "control.tenant-forbidden" }));
    expect(() => {
      authorizeExperimentCreate(ctx({ principal: ACME_OPERATOR }), {
        mode: ExperimentMode.ProfileSplit,
        tenantScope: "other",
      });
    }).toThrow(
      expect.objectContaining({
        code: "control.tenant-forbidden",
        message: "the caller may not act in this tenant",
      }),
    );

    expect(experimentNotFound()).toMatchObject({
      status: 404,
      code: "experiment.not-found",
      message: "the application refused the request",
    });

    expect(() =>
      list.handle(ctx({ query: new URLSearchParams("tenantId=acme&status=bad") })),
    ).toThrow("status is one of active, promoted, aborted, completed");
    expect(() =>
      list.handle(ctx({ query: new URLSearchParams("tenantId=acme&limit=1001") })),
    ).toThrow("limit is a whole number from 1 to 1000");
    await expect(
      gate.handle(
        ctx({ params: { experimentId: "exp-1" }, query: new URLSearchParams("variant=%20%20") }),
      ),
    ).rejects.toMatchObject({ message: "variant names the variant to check" });

    const wildcards = Array.from({ length: 100 }, (_, i) =>
      makeExperiment({
        experimentId: `w-${String(i)}`,
        tenantScope: "*",
        createdAt: new Date(1000 + i),
      }),
    );
    const owned = makeExperiment({ experimentId: "own-1", tenantScope: "acme" });
    const owned2 = makeExperiment({ experimentId: "own-2", tenantScope: "acme" });
    const listCalls: unknown[] = [];
    const expApp = asFixture<AnyTenantApp>({
      experiments: {
        list: vi.fn((query: { after?: unknown }) => {
          listCalls.push(query);
          return Promise.resolve(query.after === undefined ? wildcards : [owned]);
        }),
      },
    });
    const paged = (await list.handle(
      ctx({
        app: expApp,
        principal: ACME_OPERATOR,
        query: new URLSearchParams("tenantId=acme&limit=1"),
      }),
    )) as Record<string, unknown>[];
    expect(paged).toHaveLength(1);
    expect(paged[0]?.experimentId).toBe("own-1");
    expect(listCalls).toHaveLength(2);
    expect(listCalls[0]).not.toHaveProperty("workflow");
    expect(listCalls[0]).not.toHaveProperty("statuses");
    expect(listCalls[0]).not.toHaveProperty("after");
    expect(listCalls[1]).toMatchObject({
      after: { createdAt: new Date(1099), experimentId: "w-99" },
      limit: 100,
    });

    const fullMixed = [...wildcards.slice(0, 99), owned];
    const fullCalls: unknown[] = [];
    const fullApp = asFixture<AnyTenantApp>({
      experiments: {
        list: vi.fn((query: unknown) => {
          fullCalls.push(query);
          return Promise.resolve(fullMixed);
        }),
      },
    });
    const exactFull = (await list.handle(
      ctx({
        app: fullApp,
        principal: ACME_OPERATOR,
        query: new URLSearchParams("tenantId=acme&limit=1"),
      }),
    )) as Record<string, unknown>[];
    expect(exactFull).toHaveLength(1);
    expect(fullCalls).toHaveLength(1);

    const cappedApp = asFixture<AnyTenantApp>({
      experiments: { list: vi.fn(() => Promise.resolve([owned, owned2])) },
    });
    const capped = (await list.handle(
      ctx({
        app: cappedApp,
        principal: ACME_OPERATOR,
        query: new URLSearchParams("tenantId=acme&limit=1"),
      }),
    )) as Record<string, unknown>[];
    expect(capped).toHaveLength(1);

    const shortCalls: unknown[] = [];
    const shortApp = asFixture<AnyTenantApp>({
      experiments: {
        list: vi.fn((query: unknown) => {
          shortCalls.push(query);
          return Promise.resolve([owned]);
        }),
      },
    });
    const short = (await list.handle(
      ctx({
        app: shortApp,
        principal: ACME_OPERATOR,
        query: new URLSearchParams("tenantId=acme&limit=2"),
      }),
    )) as Record<string, unknown>[];
    expect(short).toHaveLength(1);
    expect(shortCalls).toHaveLength(1);

    const maxPage = await list.handle(
      ctx({
        app: shortApp,
        principal: ACME_OPERATOR,
        query: new URLSearchParams("tenantId=acme&limit=1000"),
      }),
    );
    expect(maxPage).toHaveLength(1);
  });

  it("validates create/reweight/step/promote/abort/close targets and messages", async () => {
    const create = changeOfRoute(EXPERIMENT_CHANGE_ROUTES, "/experiments");
    const reweight = changeOfRoute(EXPERIMENT_CHANGE_ROUTES, "/experiments/:experimentId/reweight");
    const step = changeOfRoute(EXPERIMENT_CHANGE_ROUTES, "/experiments/:experimentId/step");
    const promote = changeOfRoute(EXPERIMENT_CHANGE_ROUTES, "/experiments/:experimentId/promote");
    const abort = changeOfRoute(EXPERIMENT_CHANGE_ROUTES, "/experiments/:experimentId/abort");
    const close = changeOfRoute(EXPERIMENT_CHANGE_ROUTES, "/experiments/:experimentId/close");

    await expect(create.plan(ctx({ body: {} }))).rejects.toMatchObject({
      message: "tenantScope is required",
    });
    await expect(create.plan(ctx({ body: { tenantScope: " bad" } }))).rejects.toMatchObject({
      message: "tenantScope is not a valid tenant id",
    });
    await expect(create.plan(ctx({ body: { tenantScope: "*" } }))).rejects.toMatchObject({
      message: "mode is required",
    });
    await expect(
      create.plan(ctx({ body: { tenantScope: "*", mode: ExperimentMode.ProfileSplit } })),
    ).rejects.toMatchObject({ message: "workflow is required" });

    const createdRecord = makeExperiment({ tenantScope: "*", status: "active" });
    const app = asFixture<AnyTenantApp>({
      resolve: (token: unknown) => {
        if (token === ExperimentRepository) return { find: () => Promise.resolve(createdRecord) };
        throw new Error("unexpected token");
      },
      experiments: {
        create: () => Promise.resolve({ experiment: createdRecord }),
        reweight: () => Promise.resolve(createdRecord),
        step: () => Promise.resolve(createdRecord),
        promote: () => Promise.resolve(createdRecord),
        abort: () => Promise.resolve(makeExperiment({ status: "aborted" })),
        abortVariant: () => Promise.resolve(createdRecord),
        close: () => Promise.resolve(makeExperiment({ status: "completed" })),
      },
    });

    const created = await create.plan(
      ctx({
        app,
        body: {
          name: "n",
          workflow: " bad",
          tenantScope: "*",
          mode: ExperimentMode.ProfileSplit,
          control: { profile: "a" },
          variants: [{ variantId: "b", profile: "b", weightBps: 5000 }],
        },
      }),
    );
    expect(created).not.toHaveProperty("tenantId");
    expect(created.target).toStrictEqual({
      mode: ExperimentMode.ProfileSplit,
      tenantScope: "*",
    });
    expect(created.result?.()).toStrictEqual({});
    await created.run();
    expect(created.result?.()).toStrictEqual({ experimentId: "exp-1", status: "active" });

    const singleRecord = makeExperiment({ tenantScope: "acme", status: "active" });
    const singleApp = asFixture<AnyTenantApp>({
      resolve: (token: unknown) => {
        if (token === ExperimentRepository) return { find: () => Promise.resolve(singleRecord) };
        throw new Error("unexpected token");
      },
      experiments: {
        create: () => Promise.resolve({ experiment: singleRecord }),
        reweight: () => Promise.resolve(singleRecord),
      },
    });
    const singleCreated = await create.plan(
      ctx({
        app: singleApp,
        body: {
          name: "n",
          workflow: "wf",
          tenantScope: "acme",
          mode: ExperimentMode.ProfileSplit,
          control: { profile: "a" },
          variants: [{ variantId: "b", profile: "b", weightBps: 5000 }],
        },
      }),
    );
    expect(singleCreated.tenantId).toBe("acme");
    expect(singleCreated.target).toStrictEqual({
      mode: ExperimentMode.ProfileSplit,
      workflow: "wf",
    });

    const emptyRw = await reweight.plan(
      ctx({ app: singleApp, params: { experimentId: "exp-1" }, body: { weights: {} } }),
    );
    expect(emptyRw.tenantId).toBe("acme");
    expect(emptyRw.target).toStrictEqual({
      experimentId: "exp-1",
      mode: ExperimentMode.ProfileSplit,
    });

    for (const badWeights of ["str", null, [], 42]) {
      await expect(
        reweight.plan(
          ctx({ app, params: { experimentId: "exp-1" }, body: { weights: badWeights } }),
        ),
      ).rejects.toMatchObject({
        message: "weights is an object mapping variant ids to basis points",
      });
    }
    await expect(
      reweight.plan(ctx({ app, params: { experimentId: "exp-1" }, body: { addVariants: "nope" } })),
    ).rejects.toMatchObject({ message: "addVariants is a list of variant specifications" });

    const rw = await reweight.plan(
      ctx({
        app,
        params: { experimentId: "exp-1" },
        body: { addVariants: [{ variantId: "v2", profile: "b", weightBps: 100 }] },
      }),
    );
    expect(rw.target).toStrictEqual({
      experimentId: "exp-1",
      mode: ExperimentMode.ProfileSplit,
      tenantScope: "*",
      variantIds: ["v2"],
    });
    await rw.run();
    expect(rw.result?.()).toStrictEqual({ status: "active" });

    await expect(
      step.plan(ctx({ app, params: { experimentId: "exp-1" }, body: {} })),
    ).rejects.toMatchObject({ message: "variantId is required" });
    await expect(
      step.plan(
        ctx({ app, params: { experimentId: "exp-1" }, body: { variantId: "v1", fromBps: 10001 } }),
      ),
    ).rejects.toMatchObject({
      message: "fromBps is a whole number of basis points from 0 to 10000, in steps of 10",
    });
    const st = await step.plan(
      ctx({ app, params: { experimentId: "exp-1" }, body: { variantId: "v1", fromBps: 10000 } }),
    );
    expect(st.target).toMatchObject({ variantId: "v1" });
    const stNoBps = await step.plan(
      ctx({ app, params: { experimentId: "exp-1" }, body: { variantId: "v1" } }),
    );
    expect(stNoBps.target).toMatchObject({ variantId: "v1" });

    const pr = await promote.plan(
      ctx({ app, params: { experimentId: "exp-1" }, body: { variantId: "v1" } }),
    );
    expect(pr.target).toMatchObject({ variantId: "v1" });

    const abAll = await abort.plan(ctx({ app, params: { experimentId: "exp-1" }, body: {} }));
    expect(abAll.target).not.toHaveProperty("variantId");
    expect(abAll.result?.()).toStrictEqual({});
    await abAll.run();
    expect(abAll.result?.()).toStrictEqual({ status: "aborted" });

    const abOne = await abort.plan(
      ctx({ app, params: { experimentId: "exp-1" }, body: { variantId: "v1" } }),
    );
    expect(abOne.target).toMatchObject({ variantId: "v1" });

    await expect(
      close.plan(ctx({ app, params: { experimentId: "exp-1" }, body: { "Stryker was here": 1 } })),
    ).rejects.toMatchObject({ code: "control.body-invalid" });
    await expect(
      close.plan(ctx({ app, params: { experimentId: "exp-1" }, body: { extra: 1 } })),
    ).rejects.toMatchObject({ code: "control.body-invalid" });
    const cl = await close.plan(ctx({ app, params: { experimentId: "exp-1" }, body: {} }));
    await cl.run();
    expect(cl.result?.()).toStrictEqual({ status: "completed" });
  });
});
