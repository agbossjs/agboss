/** Focused unit tests for control-plane route tables, change orchestration, and route helpers (#1626, #1664, #1665). */
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { ErasureAbandonNotKeptError } from "../../../src/app/erase-options.js";
import { ErasureBlockedByPausesError } from "../../../src/app/erase-scope.js";
import { openedCursor, queryHashOf, sealedCursor } from "../../../src/app/query-cursor.js";
import { attachChannelSeam } from "../../../src/app/channel-seam.js";
import type { AnyTenantApp } from "../../../src/app/types.js";
import { leftByChange } from "../../../src/core/made-change.js";
import { changed } from "../../../src/http/control-plane/change.js";
import { compactExecutionOf } from "../../../src/http/control-plane/compact-execution.js";
import { lastLineFactsOf, namedFailure } from "../../../src/http/control-plane/erase-failure.js";
import { streamOf } from "../../../src/http/control-plane/ndjson.js";
import {
  numberField,
  ownerFields,
  positiveField,
  scopedChangeOf,
  selectorField,
  textField,
  flagField,
  choiceField,
} from "../../../src/http/control-plane/mutation-input.js";
import { overrideOf } from "../../../src/http/control-plane/pause-override.js";
import { ControlPlaneRefusal } from "../../../src/http/control-plane/refusal.js";
import {
  matched,
  pathValue,
  type ChangeRoute,
  type RouteContext,
} from "../../../src/http/control-plane/route-types.js";
import { ERASE_ROUTES } from "../../../src/http/control-plane/routes-erase.js";
import { EXECUTION_CHANGE_ROUTES } from "../../../src/http/control-plane/routes-executions-change.js";
import { EXPERIMENT_ROUTES } from "../../../src/http/control-plane/routes-experiments.js";
import { EXPERIMENT_CHANGE_ROUTES } from "../../../src/http/control-plane/routes-experiments-change.js";
import { HOLD_ROUTES } from "../../../src/http/control-plane/routes-holds.js";
import { PAUSE_ROUTES } from "../../../src/http/control-plane/routes-pauses.js";
import { READ_ROUTES } from "../../../src/http/control-plane/routes-read.js";
import { REFLECTION_ROUTES } from "../../../src/http/control-plane/routes-reflection.js";
import { REFLECTION_CHANGE_ROUTES } from "../../../src/http/control-plane/routes-reflection-change.js";
import { SCHEDULE_ROUTES } from "../../../src/http/control-plane/routes-schedules.js";
import { THREAD_ROUTES } from "../../../src/http/control-plane/routes-threads.js";
import { listThreadExecutions } from "../../../src/http/control-plane/thread-executions.js";
import type { ControlPlanePrincipal } from "../../../src/http/control-plane/types.js";
import * as historySearch from "../../../src/infrastructure/execution-history-search.js";
import {
  ExecutionHistoryRepository,
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../../src/infrastructure/execution-history.repository.js";
import type { LogEntry } from "../../../src/infrastructure/logger.js";
import type { PauseRecord } from "../../../src/infrastructure/pause-record.js";
import { LogPipeline } from "../../../src/logging/log-pipeline.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { ApplicationContext } from "../../../src/flow/context/application-context.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { asFixture } from "../../helpers/as-fixture.js";

const PRINCIPAL_ADMIN: ControlPlanePrincipal = {
  actor: { id: "alice" },
  roles: new Set(["admin"]),
  grants: new Set(),
  allowedTenants: "all",
};

const PRINCIPAL_ERASER: ControlPlanePrincipal = {
  actor: { id: "eli" },
  roles: new Set(["eraser"]),
  grants: new Set(),
  allowedTenants: new Set(["acme"]),
};

const PRINCIPAL_OPERATOR: ControlPlanePrincipal = {
  actor: { id: "olga" },
  roles: new Set(["operator"]),
  grants: new Set(["override-assignee"]),
  allowedTenants: "all",
};

const jsonReq = (body?: unknown): IncomingMessage => {
  const payload = body === undefined ? "" : JSON.stringify(body);
  const stream = Readable.from(payload === "" ? [] : [Buffer.from(payload)]);
  const req = Object.assign(stream, {
    headers: payload === "" ? {} : { "content-type": "application/json" },
    socket: new Socket(),
  });
  return asFixture<IncomingMessage>(req);
};

const BASE_CONTEXT = (): Omit<RouteContext, "req" | "res"> => ({
  app: asFixture<AnyTenantApp>({}),
  principal: PRINCIPAL_ADMIN,
  params: {},
  query: new URLSearchParams(),
  maxBody: 1024 * 64,
  scoringLimits: {},
  clock: new VirtualClock(new Date("2026-01-01T00:00:00.000Z")),
});

const makeContext = (overrides: Partial<RouteContext> & { body?: unknown } = {}): RouteContext => {
  const req = overrides.req ?? jsonReq(overrides.body);
  const res = overrides.res ?? new ServerResponse(req);
  const { body: _body, ...rest } = overrides;
  return { ...BASE_CONTEXT(), ...rest, req, res };
};

interface TakenEntry extends LogEntry {
  readonly own?: Readonly<Record<string, unknown>>;
}

const auditParts = (
  take: (entry: TakenEntry) => Promise<boolean> = () => Promise.resolve(true),
) => {
  const entries: TakenEntry[] = [];
  const clock = new VirtualClock(new Date("2026-01-01T00:00:00.000Z"));
  const pipeline = asFixture<LogPipeline>({
    taken: (entry: TakenEntry) => {
      entries.push(entry);
      return take(entry);
    },
  });
  return {
    entries,
    parts: {
      pipeline,
      clock,
      pseudonymOf: (tenantId: string, id: string) => `p:${tenantId}:${id}`,
    },
  };
};

const baseRecord = (extra: Partial<ExecutionHistoryRecord> = {}): ExecutionHistoryRecord =>
  asFixture<ExecutionHistoryRecord>({
    executionId: "ex-1",
    rootExecutionId: "ex-1",
    threadId: "th-1",
    tenantId: "acme",
    application: { name: "app", version: "1", instanceId: "i-1" },
    workflow: { name: "wf", version: "2" },
    status: ExecutionHistoryStatus.Running,
    startedAt: "2026-01-01T00:00:00.000Z",
    start: { name: "Start", kind: ComponentKind.WorkflowStart },
    input: { secret: 1 },
    contexts: { tenant: {}, execution: {} },
    feedback: [{ recordedAt: "2026-01-01T00:00:01.000Z", score: 1, kind: "thumbs", tags: [] }],
    anomalies: [{ code: "slow", markedAt: "2026-01-01T00:00:01.000Z" }],
    ...extra,
  });

const flushMicrotasks = async (): Promise<void> => {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
};

describe("control-plane route tables", () => {
  it("declares exact methods, paths, capabilities, actions, and flags for every route", () => {
    const summarize = (
      routes: readonly {
        method: string;
        path: string;
        capability: string;
        action?: string;
        isErasure?: true;
        isEmergency?: true;
        isReadOnly?: true;
      }[],
    ) =>
      routes.map((r) => ({
        method: r.method,
        path: r.path,
        capability: r.capability,
        ...(r.action === undefined ? {} : { action: r.action }),
        ...(r.isErasure === undefined ? {} : { isErasure: r.isErasure }),
        ...(r.isEmergency === undefined ? {} : { isEmergency: r.isEmergency }),
        ...(r.isReadOnly === undefined ? {} : { isReadOnly: r.isReadOnly }),
      }));

    expect(summarize(HOLD_ROUTES)).toStrictEqual([
      { method: "POST", path: "/holds/lift", capability: "operate", action: "holds.lift" },
      { method: "POST", path: "/holds/cancel", capability: "operate", action: "holds.cancel" },
    ]);
    expect(summarize(PAUSE_ROUTES)).toStrictEqual([
      {
        method: "POST",
        path: "/pauses/:pauseId/answer",
        capability: "operate",
        action: "pauses.answer",
      },
      {
        method: "POST",
        path: "/pauses/:pauseId/reassign",
        capability: "operate",
        action: "pauses.reassign",
      },
      {
        method: "POST",
        path: "/pauses/:pauseId/timeout",
        capability: "operate",
        action: "pauses.timeout",
      },
    ]);
    expect(summarize(REFLECTION_CHANGE_ROUTES)).toStrictEqual([
      {
        method: "POST",
        path: "/reflections/score-sample",
        capability: "operate",
        action: "reflections.score-sample",
      },
    ]);
    expect(summarize(REFLECTION_ROUTES)).toStrictEqual([
      { method: "GET", path: "/reflections/summary", capability: "read" },
      { method: "GET", path: "/reflections/hotspots", capability: "read" },
      { method: "GET", path: "/reflections/anomalies", capability: "read" },
      { method: "GET", path: "/reflections/samples/:executionId", capability: "read" },
    ]);
    expect(summarize(SCHEDULE_ROUTES)).toStrictEqual([
      { method: "GET", path: "/schedules", capability: "read" },
      {
        method: "POST",
        path: "/schedules/:name/pause",
        capability: "operate",
        action: "schedules.pause",
      },
      {
        method: "POST",
        path: "/schedules/:name/resume",
        capability: "operate",
        action: "schedules.resume",
      },
      {
        method: "POST",
        path: "/schedules/:name/trigger",
        capability: "operate",
        action: "schedules.trigger",
      },
    ]);
    expect(summarize(THREAD_ROUTES)).toStrictEqual([
      {
        method: "POST",
        path: "/threads/:threadId/cancel",
        capability: "operate",
        action: "threads.cancel",
        isEmergency: true,
      },
      {
        method: "POST",
        path: "/threads/:threadId/stop",
        capability: "operate",
        action: "threads.stop",
        isEmergency: true,
      },
      {
        method: "POST",
        path: "/threads/:threadId/pause",
        capability: "operate",
        action: "threads.pause",
        isEmergency: true,
      },
      {
        method: "POST",
        path: "/threads/:threadId/unpause",
        capability: "operate",
        action: "threads.unpause",
      },
      {
        method: "POST",
        path: "/threads/:threadId/steer",
        capability: "operate",
        action: "threads.steer",
      },
    ]);
    expect(summarize(ERASE_ROUTES)).toStrictEqual([
      {
        method: "POST",
        path: "/erase",
        capability: "erase",
        action: "erase.start",
        isErasure: true,
      },
      { method: "GET", path: "/erase/:jobId", capability: "erase" },
      {
        method: "POST",
        path: "/erase/:jobId/cancel",
        capability: "erase",
        action: "erase.cancel",
        isErasure: true,
      },
    ]);
    expect(summarize(EXECUTION_CHANGE_ROUTES)).toStrictEqual([
      {
        method: "POST",
        path: "/executions/:id/feedback",
        capability: "operate",
        action: "executions.feedback",
      },
      {
        method: "POST",
        path: "/outbound-calls/:id/settle",
        capability: "operate",
        action: "outbound-calls.settle",
      },
      {
        method: "POST",
        path: "/executions/export",
        capability: "operate",
        action: "executions.export",
        isReadOnly: true,
      },
      {
        method: "POST",
        path: "/snapshots/activate",
        capability: "admin",
        action: "snapshots.activate",
      },
    ]);
    expect(summarize(READ_ROUTES)).toStrictEqual([
      { method: "GET", path: "/health", capability: "read" },
      { method: "GET", path: "/pauses", capability: "read" },
      { method: "GET", path: "/threads/:threadId/history", capability: "read" },
      { method: "GET", path: "/holds", capability: "read" },
      { method: "GET", path: "/executions", capability: "read" },
      { method: "GET", path: "/executions/stats", capability: "read" },
      { method: "GET", path: "/executions/pending-outbound", capability: "read" },
      { method: "GET", path: "/executions/:id", capability: "read" },
      { method: "GET", path: "/executions/:id/audit", capability: "read" },
      { method: "GET", path: "/executions/:id/outbound", capability: "read" },
      { method: "GET", path: "/executions/:id/stream", capability: "read" },
      { method: "GET", path: "/snapshots", capability: "read" },
    ]);
    expect(summarize(EXPERIMENT_ROUTES)).toStrictEqual([
      { method: "GET", path: "/experiments", capability: "read" },
      { method: "GET", path: "/experiments/:experimentId", capability: "read" },
      { method: "GET", path: "/experiments/:experimentId/gate", capability: "read" },
    ]);
    expect(summarize(EXPERIMENT_CHANGE_ROUTES)).toStrictEqual([
      {
        method: "POST",
        path: "/experiments",
        capability: "operate",
        action: "experiments.create",
      },
      {
        method: "POST",
        path: "/experiments/:experimentId/reweight",
        capability: "operate",
        action: "experiments.reweight",
      },
      {
        method: "POST",
        path: "/experiments/:experimentId/step",
        capability: "operate",
        action: "experiments.step",
      },
      {
        method: "POST",
        path: "/experiments/:experimentId/promote",
        capability: "operate",
        action: "experiments.promote",
      },
      {
        method: "POST",
        path: "/experiments/:experimentId/abort",
        capability: "operate",
        action: "experiments.abort",
      },
      {
        method: "POST",
        path: "/experiments/:experimentId/close",
        capability: "operate",
        action: "experiments.close",
      },
    ]);
  });
});

describe("route-types pathValue and matched", () => {
  it("throws descriptive TypeError when param is absent", () => {
    expect(() => pathValue(makeContext({ params: {} }), "jobId")).toThrow(
      new TypeError("the route has no :jobId"),
    );
  });

  it("rejects empty param segments, matches non-empty literal values, and keeps the first tie", () => {
    const first: ChangeRoute = {
      method: "POST",
      path: "/:a/x",
      capability: "operate",
      action: "first",
      plan: () => Promise.reject(new Error("unused")),
    };
    const second: ChangeRoute = {
      method: "POST",
      path: "/y/:b",
      capability: "operate",
      action: "second",
      plan: () => Promise.reject(new Error("unused")),
    };
    const withParam: ChangeRoute = {
      method: "POST",
      path: "/items/:id",
      capability: "operate",
      action: "item",
      plan: () => Promise.reject(new Error("unused")),
    };
    expect(matched([withParam], "/items/")).toBeUndefined();
    expect(matched([withParam], "/items/Stryker was here!")?.params).toStrictEqual({
      id: "Stryker was here!",
    });
    expect(matched([first, second], "/y/x")?.candidates).toStrictEqual([first]);
  });
});

describe("change orchestration", () => {
  it("reports exact refusal messages for query params and unavailable audit", async () => {
    const route: ChangeRoute = {
      method: "POST",
      path: "/do",
      capability: "operate",
      action: "do",
      plan: () => Promise.resolve({ target: { k: "v" }, run: () => Promise.resolve({ ok: true }) }),
    };
    const { parts } = auditParts();
    await expect(
      changed(parts, route, makeContext({ query: new URLSearchParams("x=1") }), "r-1"),
    ).rejects.toMatchObject({
      status: 400,
      code: "control.query-invalid",
      message: "a change takes its fields in the body, none in the query",
    });

    const denied = auditParts(() => Promise.resolve(false));
    await expect(changed(denied.parts, route, makeContext(), "r-2")).rejects.toMatchObject({
      status: 503,
      code: "control.audit-unavailable",
      message: "nothing was changed: the audit entry of the change could not be written",
    });
  });

  it("handles destroyed responses, null sockets, non-aborted completion, and stream failures before write", async () => {
    const route: ChangeRoute = {
      method: "POST",
      path: "/do",
      capability: "operate",
      action: "do",
      plan: () => Promise.resolve({ target: {}, run: () => Promise.resolve(undefined) }),
    };
    const destroyedAudit = auditParts();
    const destroyedReq = jsonReq();
    const destroyedRes = asFixture<ServerResponse>({
      destroyed: true,
      headersSent: false,
      statusCode: 0,
      writableFinished: false,
      socket: { destroyed: true },
      once: vi.fn(),
    });
    await changed(
      destroyedAudit.parts,
      route,
      makeContext({ req: destroyedReq, res: destroyedRes }),
      "r-3",
    );
    await vi.waitFor(() => {
      expect(destroyedAudit.entries).toHaveLength(2);
    });
    expect(destroyedAudit.entries.at(-1)?.own).toMatchObject({ status: 0, aborted: true });

    const nullSocketAudit = auditParts();
    const nullSocketReq = jsonReq();
    const nullSocketRes = new ServerResponse(nullSocketReq);
    Object.defineProperty(nullSocketRes, "socket", { value: null });
    await changed(
      nullSocketAudit.parts,
      route,
      makeContext({ req: nullSocketReq, res: nullSocketRes }),
      "r-4",
    );
    nullSocketRes.end();
    Object.defineProperty(nullSocketRes, "writableFinished", { value: true });
    nullSocketRes.emit("close");
    await flushMicrotasks();
    expect(nullSocketAudit.entries.at(-1)?.own).not.toHaveProperty("aborted");

    const streamFailAudit = auditParts();
    const streamFailReq = jsonReq();
    const streamFailRes = new ServerResponse(streamFailReq);
    const failStreamAfterHeader = async (res: ServerResponse): Promise<void> => {
      await streamOf(res, new VirtualClock(new Date("2026-01-01T00:00:00.000Z")), async (write) => {
        await write({ ok: true });
        throw new Error("mid-stream");
      });
    };
    const failingPlan: ChangeRoute = {
      method: "POST",
      path: "/do",
      capability: "operate",
      action: "do",
      plan: async () => {
        await failStreamAfterHeader(streamFailRes);
        throw new Error("boom");
      },
    };
    await expect(
      changed(
        streamFailAudit.parts,
        failingPlan,
        makeContext({ req: streamFailReq, res: streamFailRes }),
        "r-5",
      ),
    ).rejects.toBeInstanceOf(ControlPlaneRefusal);
    streamFailRes.emit("close");
    await flushMicrotasks();
    expect(streamFailAudit.entries.at(-1)?.own).toMatchObject({
      phase: "outcome",
      errorCode: "control.failed",
    });
    expect(streamFailAudit.entries.at(-1)?.own).not.toHaveProperty("mayHaveRun");

    const brokenAudit = auditParts();
    const brokenReq = jsonReq();
    const brokenRes = new ServerResponse(brokenReq);
    const brokenRoute: ChangeRoute = {
      method: "POST",
      path: "/stream",
      capability: "operate",
      action: "stream",
      isReadOnly: true,
      plan: () =>
        Promise.resolve({
          target: {},
          run: () => failStreamAfterHeader(brokenRes),
        }),
    };
    await changed(
      brokenAudit.parts,
      brokenRoute,
      makeContext({ req: brokenReq, res: brokenRes }),
      "r-6",
    );
    brokenRes.emit("close");
    await flushMicrotasks();
    expect(brokenAudit.entries.at(-1)?.own).toMatchObject({ errorCode: "control.stream-failed" });
    expect(brokenAudit.entries.at(-1)?.own).not.toHaveProperty("mayHaveRun");
  });
});

describe("compactExecutionOf", () => {
  it("omits absent optional fields and includes present ones", () => {
    const minimal = compactExecutionOf(baseRecord());
    expect(minimal).not.toHaveProperty("finish");
    expect(minimal).not.toHaveProperty("endedAt");
    expect(minimal).not.toHaveProperty("totalUsd");
    expect(minimal).not.toHaveProperty("payloadCompacted");

    const full = compactExecutionOf(
      baseRecord({
        finish: {
          name: "Done",
          kind: ComponentKind.WorkflowFinish,
          promptHash: "p",
          schemaHash: "s",
        },
        endedAt: "2026-01-01T00:01:00.000Z",
        payloadCompacted: true,
        treeSummary: {
          totalUsd: 1.5,
          outputTokens: 20,
          totalTokens: 50,
          activeDurationMs: 400,
          wallDurationMs: 500,
          pauseWaitMs: 100,
        },
      }),
    );
    expect(full).toMatchObject({
      finish: "Done",
      endedAt: "2026-01-01T00:01:00.000Z",
      totalUsd: 1.5,
      totalTokens: 50,
      activeDurationMs: 400,
      payloadCompacted: true,
    });
  });
});

describe("erase-failure helpers", () => {
  it("leaves non-pause-blocked refusals and missing tenantId errors unwrapped", () => {
    const other = new ControlPlaneRefusal(400, "other.code", "nope");
    expect(namedFailure(PRINCIPAL_OPERATOR, "acme", other)).toBe(other);

    const open = new ErasureAbandonNotKeptError("job-1");
    expect(namedFailure(PRINCIPAL_ERASER, undefined, open)).toBe(open);
    expect(namedFailure(PRINCIPAL_ADMIN, undefined, open)).toBe(open);

    const blocked = new ErasureBlockedByPausesError(["p-1"]);
    const wrapped = namedFailure(PRINCIPAL_OPERATOR, "acme", blocked);
    expect(wrapped).toBeInstanceOf(ControlPlaneRefusal);
    expect(lastLineFactsOf(new ControlPlaneRefusal(400, "x", "y"), true)).toStrictEqual({});
    expect(lastLineFactsOf(new Error("boom"), true)).toStrictEqual({});
  });
});

describe("overrideOf", () => {
  it("reports passed-over fields and omits bypasses when the pause has no assignees", async () => {
    const pauseWithAll = asFixture<PauseRecord>({
      pauseId: "p-1",
      tenantId: "acme",
      assignees: ["u-1", "u-2"],
      assigneeGroups: ["g-1"],
      assigneeOrgId: "org-1",
      channel: "slack",
    });
    const pauseWithoutAssignees = asFixture<PauseRecord>({
      pauseId: "p-2",
      tenantId: "acme",
    });
    const app = asFixture<AnyTenantApp>({});
    attachChannelSeam(app, () =>
      asFixture({
        hasTenantContext: true,
        goneChannelOf: () => undefined,
        pauses: {
          findPageByTenantId: (_tenantId: string, filter: { pauseId?: string }) =>
            Promise.resolve({
              pauses: [filter.pauseId === "p-1" ? pauseWithAll : pauseWithoutAssignees],
            }),
          findPageOfAllTenants: () => Promise.resolve({ pauses: [] }),
        },
      }),
    );

    const full = await overrideOf(
      makeContext({ app, principal: PRINCIPAL_OPERATOR }),
      { anyAssignee: true },
      "p-1",
      { tenantId: "acme" },
    );
    expect(full).toStrictEqual({
      about: {
        anyAssignee: true,
        bypassedAssigneeGroups: ["g-1"],
        bypassedAssigneeGroupCount: 1,
        bypassedOrgId: "org-1",
        bypassedChannel: "slack",
      },
      bypasses: ["u-1", "u-2"],
    });

    const bare = await overrideOf(
      makeContext({ app, principal: PRINCIPAL_OPERATOR }),
      { anyAssignee: true },
      "p-2",
      { tenantId: "acme" },
    );
    expect(bare).toStrictEqual({ about: { anyAssignee: true } });
    expect(bare).not.toHaveProperty("bypasses");
  });
});

describe("mutation-input helpers", () => {
  it("enforces exact validation messages and numeric boundaries", async () => {
    await expect(
      scopedChangeOf(makeContext({ body: { tenantId: "acme", allTenants: true } }), []),
    ).rejects.toMatchObject({ message: "tenantId and allTenants exclude each other" });

    expect(() => textField({ name: 123 }, "name")).toThrow("name is text");
    expect(() => selectorField({ id: "" }, "id")).toThrow(
      "id is empty: name one, or leave the field out",
    );
    expect(() => flagField({ flag: "yes" }, "flag")).toThrow("flag is true or false");
    expect(() => numberField({ n: "1" }, "n")).toThrow("n is a whole number");
    expect(() => numberField({ n: 1.5 }, "n")).toThrow("n is a whole number");
    expect(() => numberField({ n: -1 }, "n")).toThrow("n is a whole number");
    expect(leftByChange(new Error("unmarked"))).toBe(false);
    expect(numberField({ n: 0 }, "n")).toBe(0);
    expect(() => positiveField({ p: "1" }, "p")).toThrow(/^p is a number above 0$/);
    expect(() => positiveField({ p: 0 }, "p")).toThrow(/^p is a number above 0$/);
    expect(() => positiveField({ p: 2 }, "p", 1)).toThrow(/^p is a number above 0 and up to 1$/);
    expect(positiveField({ p: 1 }, "p", 1)).toBe(1);
    expect(() => choiceField({ mode: "bad" }, "mode", ["a", "b"])).toThrow("mode is one of a, b");
    expect(ownerFields({ ownerId: "o", anyOwner: true, reason: "why" })).toStrictEqual({
      ownerId: "o",
      anyOwner: true,
      reason: "why",
    });
  });
});

describe("listThreadExecutions", () => {
  it("enforces limit, cursor, sorting, and pagination boundaries", async () => {
    const r1 = baseRecord({
      executionId: "ex-1",
      startedAt: "2026-01-01T00:00:01.000Z",
    });
    const r2 = baseRecord({
      executionId: "ex-2",
      startedAt: "2026-01-01T00:00:02.000Z",
    });
    const findAll = vi.fn(() => Promise.resolve([r2, r1]));
    const app = asFixture<AnyTenantApp>({
      resolve: (token: unknown) => {
        if (token === ExecutionHistoryRepository) return { findAllByTenantIdAndThreadId: findAll };
        if (token === ApplicationContext) return { retention: { executionRecords: 1000 } };
        throw new Error("unexpected token");
      },
    });
    const ctx = (query = "tenantId=acme") =>
      makeContext({ app, query: new URLSearchParams(query) });

    await expect(
      listThreadExecutions(ctx(), "th-1", { limit: "2" }, (x) => x),
    ).rejects.toMatchObject({
      code: "control.query-invalid",
      message: "limit is a whole number from 1 to 1000",
    });
    await expect(
      listThreadExecutions(ctx(), "th-1", { limit: 1.5 }, (x) => x),
    ).rejects.toMatchObject({
      code: "control.query-invalid",
      message: "limit is a whole number from 1 to 1000",
    });
    await expect(listThreadExecutions(ctx(), "th-1", { limit: 0 }, (x) => x)).rejects.toMatchObject(
      {
        message: "limit is a whole number from 1 to 1000",
      },
    );
    await expect(
      listThreadExecutions(ctx(), "th-1", { limit: 1001 }, (x) => x),
    ).rejects.toMatchObject({
      message: "limit is a whole number from 1 to 1000",
    });
    expect(await listThreadExecutions(ctx(), "th-1", { limit: 1000 }, (x) => x)).toMatchObject({
      items: [r1, r2],
    });
    expect(await listThreadExecutions(ctx(), "th-1", { limit: 2 }, (x) => x)).not.toHaveProperty(
      "nextCursor",
    );

    const firstPage = await listThreadExecutions(ctx(), "th-1", { limit: 1 }, (x) => x);
    expect(firstPage.items).toStrictEqual([r1]);
    expect(firstPage.nextCursor).toBeDefined();

    await expect(
      listThreadExecutions(ctx(), "th-1", { cursor: 123 }, (x) => x),
    ).rejects.toMatchObject({
      message: "a cursor is the nextCursor of a page before: a non-empty text",
    });
    await expect(
      listThreadExecutions(ctx(), "th-1", { cursor: "" }, (x) => x),
    ).rejects.toMatchObject({
      message: "a cursor is the nextCursor of a page before: a non-empty text",
    });
    const badSealed = sealedCursor("not-valid", queryHashOf({ scope: "acme", threadId: "th-1" }));
    await expect(
      listThreadExecutions(ctx(), "th-1", { cursor: badSealed }, (x) => x),
    ).rejects.toMatchObject({
      message: "a cursor is the nextCursor of a page before, as the store gave it",
    });
    const expectedEnvelopeProblem = openedCursor(
      "bad-envelope",
      queryHashOf({ scope: "acme", threadId: "th-1" }),
    ).problem;
    await expect(
      listThreadExecutions(ctx(), "th-1", { cursor: "bad-envelope" }, (x) => x),
    ).rejects.toMatchObject({
      code: "control.query-invalid",
      message: expectedEnvelopeProblem,
    });
    const nonRangeError = new TypeError("unexpected cursor parse failure");
    vi.spyOn(historySearch, "historyPositionOf").mockImplementationOnce(() => {
      throw nonRangeError;
    });
    await expect(listThreadExecutions(ctx(), "th-1", { cursor: badSealed }, (x) => x)).rejects.toBe(
      nonRangeError,
    );
    await expect(
      listThreadExecutions(ctx(), "th-1", { extra: "1" }, (x) => x),
    ).rejects.toMatchObject({
      message: "threadId takes only tenantId, compact, limit and cursor",
    });
  });
});
