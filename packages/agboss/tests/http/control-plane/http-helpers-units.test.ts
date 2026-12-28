/**
 * Focused unit tests for control-plane HTTP helpers: `instant`, `body`, `target`, `query`,
 * `refusal`, `ndjson`, `listener`, `failure`, `scope`, and `dry-run`.
 */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { AnyTenantApp } from "../../../src/app/types.js";
import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { AGBossError } from "../../../src/core/errors.js";
import { ApplicationContext } from "../../../src/flow/context/application-context.js";
import { ControlPlaneAuthResult } from "../../../src/http/control-plane/auth-result.js";
import { bodyOf } from "../../../src/http/control-plane/body.js";
import { interruptDryRun, pauseDryRun } from "../../../src/http/control-plane/dry-run.js";
import { answerFor } from "../../../src/http/control-plane/failure.js";
import { INSTANT_FORM, instantOf } from "../../../src/http/control-plane/instant.js";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import { streamOf } from "../../../src/http/control-plane/ndjson.js";
import { queryOf } from "../../../src/http/control-plane/query.js";
import {
  ControlPlaneRefusal,
  sendJson,
  sendRefusal,
} from "../../../src/http/control-plane/refusal.js";
import type { RouteContext } from "../../../src/http/control-plane/route-types.js";
import {
  namedTenantOf,
  requireAllTenants,
  requireCapability,
  requireKeptRecords,
  scopeOf,
  tenantOf,
} from "../../../src/http/control-plane/scope.js";
import { baseOf, decoded, pathUnder } from "../../../src/http/control-plane/target.js";
import { secret } from "../../../src/environments/secret.js";
import { Clock } from "../../../src/infrastructure/clock.js";
import { Logger } from "../../../src/infrastructure/logger.js";
import { markKeepsNoRecords } from "../../../src/infrastructure/execution-history-export.js";
import { LogPipeline } from "../../../src/logging/log-pipeline.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { ThreadStatus } from "../../../src/turns/index.js";
import type { ControlPlaneScoringLimits } from "../../../src/http/control-plane/options.js";
import { bytes, seconds } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";

class FakeReq extends EventEmitter {
  headers: Record<string, string | undefined>;
  closed: boolean;
  destroyed: boolean;
  readableEnded: boolean;
  url: string | undefined;
  method: string | undefined;
  pause = vi.fn();

  constructor(
    init: {
      headers?: Record<string, string | undefined>;
      closed?: boolean;
      destroyed?: boolean;
      readableEnded?: boolean;
      url?: string | undefined;
      method?: string | undefined;
    } = {},
  ) {
    super();
    this.headers = init.headers ?? {};
    this.closed = init.closed ?? false;
    this.destroyed = init.destroyed ?? false;
    this.readableEnded = init.readableEnded ?? false;
    this.url = init.url;
    this.method = init.method;
  }

  asMessage(): IncomingMessage {
    return asFixture<IncomingMessage>(this);
  }
}

class FakeSocket extends EventEmitter {
  destroyed: boolean;
  destroy = vi.fn();
  end = vi.fn();

  constructor(destroyed = false) {
    super();
    this.destroyed = destroyed;
  }
}

class FakeRes extends EventEmitter {
  headersSent = false;
  destroyed = false;
  socket: FakeSocket | null;
  statusCode = 0;
  writtenHeaders: Record<string, string> = {};
  chunks: Buffer[] = [];
  ended = false;
  headers = new Map<string, string>();
  writeReturns = true;

  writeHead = vi.fn((status: number, headers?: Record<string, string>) => {
    this.statusCode = status;
    this.headersSent = true;
    this.writtenHeaders = headers ?? {};
    return this;
  });
  setHeader = vi.fn((name: string, value: string) => {
    this.headers.set(name.toLowerCase(), value);
  });
  write = vi.fn((chunk: Buffer) => {
    this.chunks.push(chunk);
    return this.writeReturns;
  });
  end = vi.fn((text?: string) => {
    if (text !== undefined) this.chunks.push(Buffer.from(text));
    this.ended = true;
    this.emit("finish");
  });
  destroy = vi.fn(() => {
    this.destroyed = true;
  });

  constructor(socket: FakeSocket | null = null) {
    super();
    this.socket = socket;
  }

  asResponse(): ServerResponse {
    return asFixture<ServerResponse>(this);
  }
}

const makeSocket = (destroyed = false) => new FakeSocket(destroyed);

const makeRouteContext = (
  query: string,
  allowedTenants: "all" | ReadonlySet<string>,
  roles: ReadonlySet<"viewer" | "operator" | "eraser" | "admin"> = new Set(["viewer"]),
  app?: AnyTenantApp,
): RouteContext =>
  asFixture<RouteContext>({
    query: new URLSearchParams(query),
    principal: { actor: { id: "alice" }, roles, allowedTenants },
    app,
  });

describe("control-plane instantOf", () => {
  it("accepts ISO dates and times with explicit offset", () => {
    expect(instantOf("2026-12-01")?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(instantOf("2026-12-01T10:20Z")?.toISOString()).toBe("2026-12-01T10:20:00.000Z");
    expect(instantOf("2026-12-01T10:20:30Z")?.toISOString()).toBe("2026-12-01T10:20:30.000Z");
    expect(instantOf("2026-12-01T10:20:30.1Z")?.toISOString()).toBe("2026-12-01T10:20:30.100Z");
    expect(instantOf("2026-12-01T10:20:30.123456789Z")?.toISOString()).toBe(
      "2026-12-01T10:20:30.123Z",
    );
    expect(instantOf("2026-12-01T10:20+02:00")?.toISOString()).toBe("2026-12-01T08:20:00.000Z");
    expect(instantOf("2026-12-01T10:20-05:30")?.toISOString()).toBe("2026-12-01T15:50:00.000Z");
  });

  it("rejects malformed ISO strings across anchors, digits, separators, fraction, and offset", () => {
    const invalid = [
      "x2026-12-01",
      "foo 2026-12-01",
      "2026-12-01x",
      "26-12-01",
      "202a-12-01",
      "2026-1-01",
      "2026-ab-01",
      "2026-12-1",
      "2026-12-ab",
      "2026-12-01T1:20Z",
      "2026-12-01Taa:20Z",
      "2026-12-01T10:2Z",
      "2026-12-01T10:aaZ",
      "2026-12-01T10:20:3Z",
      "2026-12-01T10:20:aaZ",
      "2026-12-01T10:20:30.Z",
      "2026-12-01T10:20:30.aZ",
      "2026-12-01T10:20:30.1234567890Z",
      "2026-12-01T10:20:30A02:00",
      "2026-12-01T10:20:30+2:00",
      "2026-12-01T10:20:30+ab:00",
      "2026-12-01T10:20:30+02:0",
      "2026-12-01T10:20:30+02:ab",
      "2026-12-01T10:20:30",
      "2026-13-01",
    ];
    for (const text of invalid) expect(instantOf(text), text).toBeUndefined();
    expect(INSTANT_FORM).toBe("an ISO 8601 date, or a time with its offset");
  });
});

describe("control-plane bodyOf", () => {
  const jsonHeaders = { "content-type": "application/json" };

  it("refuses missing or non-leading JSON content-type with exact 415 message", async () => {
    for (const contentType of [undefined, "text/plain; application/json"]) {
      const req = new FakeReq({ headers: { "content-type": contentType } });
      await expect(bodyOf(req.asMessage(), 100, [])).rejects.toMatchObject({
        status: 415,
        code: "control.content-type",
        message: "the request body is application/json",
      });
    }
  });

  it("parses trimmed numeric content-length, ignores non-numeric values, and pauses on oversized declared length", async () => {
    const oversized = new FakeReq({
      headers: { ...jsonHeaders, "content-length": "  200  " },
    });
    await expect(bodyOf(oversized.asMessage(), 100, [])).rejects.toMatchObject({
      status: 413,
      code: "control.body-too-large",
      message: "the request body is too large",
    });
    expect(oversized.pause).toHaveBeenCalledOnce();

    for (const len of ["abc", "abc999", "999abc", "1e9", "0x99999", "+99999"]) {
      const req = new FakeReq({ headers: { ...jsonHeaders, "content-length": len } });
      const pending = bodyOf(req.asMessage(), 100, ["ok"]);
      req.emit("end");
      await expect(pending, len).resolves.toStrictEqual({});
      expect(req.pause).not.toHaveBeenCalled();
    }
    const arrayLen = new FakeReq({
      headers: asFixture<Record<string, string | undefined>>({
        ...jsonHeaders,
        "content-length": ["999999"],
      }),
    });
    const arrayPending = bodyOf(arrayLen.asMessage(), 100, ["ok"]);
    arrayLen.emit("end");
    await expect(arrayPending).resolves.toStrictEqual({});
    expect(arrayLen.pause).not.toHaveBeenCalled();
    expect(arrayLen.listenerCount("data")).toBe(0);
    expect(arrayLen.listenerCount("end")).toBe(0);
    expect(arrayLen.listenerCount("error")).toBe(0);
    expect(arrayLen.listenerCount("close")).toBe(0);
  });

  it("rejects already closed or destroyed incomplete requests and accepts already-ended ones", async () => {
    for (const state of [
      { closed: true, destroyed: false },
      { closed: false, destroyed: true },
    ]) {
      const req = new FakeReq({ headers: jsonHeaders, ...state, readableEnded: false });
      await expect(bodyOf(req.asMessage(), 100, [])).rejects.toMatchObject({
        status: 400,
        code: "control.body-invalid",
        message: "the request closed before its body ended",
      });
    }

    const ended = new FakeReq({
      headers: jsonHeaders,
      closed: true,
      destroyed: true,
      readableEnded: true,
    });
    const pending = bodyOf(ended.asMessage(), 100, []);
    ended.emit("end");
    await expect(pending).resolves.toStrictEqual({});
  });

  it("cleans up listeners on error, close, end, and streamed overflow", async () => {
    const errReq = new FakeReq({ headers: jsonHeaders });
    const errPending = bodyOf(errReq.asMessage(), 100, []);
    const streamError = new Error("socket reset");
    errReq.emit("error", streamError);
    await expect(errPending).rejects.toBe(streamError);
    expect(errReq.listenerCount("data")).toBe(0);
    expect(errReq.listenerCount("end")).toBe(0);
    expect(errReq.listenerCount("error")).toBe(0);
    expect(errReq.listenerCount("close")).toBe(0);

    const closeReq = new FakeReq({ headers: jsonHeaders });
    const closePending = bodyOf(closeReq.asMessage(), 100, []);
    closeReq.emit("close");
    await expect(closePending).rejects.toMatchObject({
      status: 400,
      message: "the request closed before its body ended",
    });

    const closeAfterEnd = new FakeReq({ headers: jsonHeaders, readableEnded: true });
    const endPending = bodyOf(closeAfterEnd.asMessage(), 100, []);
    let endState = "open";
    void endPending.then(
      () => {
        endState = "resolved";
      },
      () => {
        endState = "rejected";
      },
    );
    closeAfterEnd.emit("close");
    expect(closeAfterEnd.listenerCount("end")).toBe(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(endState).toBe("open");

    const bigReq = new FakeReq({ headers: jsonHeaders });
    const bigPending = bodyOf(bigReq.asMessage(), 4, []);
    bigReq.emit("data", Buffer.from("12345"));
    await expect(bigPending).rejects.toMatchObject({
      status: 413,
      message: "the request body is too large",
    });
    expect(bigReq.pause).toHaveBeenCalledOnce();
    expect(bigReq.listenerCount("data")).toBe(0);
  });

  it("rejects invalid JSON, non-object JSON, and unknown fields with exact messages", async () => {
    const cases: readonly (readonly [string, string])[] = [
      ["{bad", "the request body is not JSON"],
      ["[]", "the request body is not a JSON object"],
      ["null", "the request body is not a JSON object"],
      ['"str"', "the request body is not a JSON object"],
      ['{"extra":1}', "the request body names a field this route does not take"],
    ];
    for (const [text, message] of cases) {
      const req = new FakeReq({ headers: jsonHeaders });
      const pending = bodyOf(req.asMessage(), 100, ["allowed"]);
      req.emit("data", Buffer.from(text));
      req.emit("end");
      await expect(pending, text).rejects.toMatchObject({ status: 400, message });
    }
  });
});

describe("control-plane target", () => {
  it("strips multiple trailing slashes from baseOf", () => {
    expect(baseOf("/control/v1///")).toBe("/control/v1");
    expect(baseOf(undefined)).toBe("/control/v1");
  });

  it("validates targets and prefix boundaries in pathUnder", () => {
    expect(pathUnder("/control/v1", new FakeReq({ url: undefined }).asMessage())).toBeUndefined();
    expect(
      pathUnder("/control/v1", new FakeReq({ url: "/control/v10/x" }).asMessage()),
    ).toBeUndefined();
    expect(pathUnder("/control/v1", new FakeReq({ url: "/control/v1/x" }).asMessage())).toEqual({
      path: "/x",
      query: new URLSearchParams(),
    });
    for (const bad of ["//", "//control/v1/x", "control/v1/x", "/control/v1/../x", "http://["]) {
      expect(() => pathUnder("/control/v1", new FakeReq({ url: bad }).asMessage())).toThrowError(
        expect.objectContaining({
          status: 400,
          code: "control.target-invalid",
          message: "the request target is no path",
        }),
      );
    }
    expect(decoded({ id: "%E0%A4%A" })).toBeUndefined();
    expect(decoded({ id: "a%20b" })).toStrictEqual({ id: "a b" });
  });
});

describe("control-plane queryOf", () => {
  it("rejects unknown params, invalid numbers, and invalid flags with exact messages, and allows empty specs", () => {
    expect(queryOf(new URLSearchParams(""), {})).toStrictEqual({});
    expect(() => queryOf(new URLSearchParams("limit=1.5"), { numbers: ["limit"] })).toThrowError(
      expect.objectContaining({ message: "a number in the query is not a whole number" }),
    );
    expect(() => queryOf(new URLSearchParams("ok=yes"), { flags: ["ok"] })).toThrowError(
      expect.objectContaining({ message: "a flag in the query is true or false" }),
    );
    expect(() => queryOf(new URLSearchParams("x=1"), {})).toThrowError(
      expect.objectContaining({ message: "the query names a parameter this route does not take" }),
    );
  });
});

describe("control-plane refusal and closeAfterFlush", () => {
  it("sets ControlPlaneRefusal name and cause only when given, and sendJson sets content-type", () => {
    const cause = new Error("inner");
    const withCause = new ControlPlaneRefusal(500, "c", "m", { cause });
    expect(withCause.name).toBe("ControlPlaneRefusal");
    expect(withCause.cause).toBe(cause);
    expect("cause" in new ControlPlaneRefusal(400, "c", "m")).toBe(false);

    const res = new FakeRes();
    sendJson(res.asResponse(), 200, { ok: true });
    expect(res.writtenHeaders).toMatchObject({ "content-type": "application/json" });
  });

  it("sends ok:false, omits pauseIds when undefined, omits connection:close for non-413, and handles 413 flush/close/grace", async () => {
    const clock = new VirtualClock();
    const non413Socket = makeSocket(false);
    const non413Res = new FakeRes(non413Socket);
    sendRefusal(
      non413Res.asResponse(),
      new ControlPlaneRefusal(400, "bad", "msg", { pauseIds: ["p1"] }),
      clock,
    );
    expect(non413Res.writtenHeaders).not.toHaveProperty("connection");
    expect(JSON.parse(Buffer.concat(non413Res.chunks).toString("utf8"))).toStrictEqual({
      ok: false,
      error: { code: "bad", message: "msg", pauseIds: ["p1"] },
    });
    expect(non413Socket.end).not.toHaveBeenCalled();

    const nullSocketRes = new FakeRes(null);
    sendRefusal(nullSocketRes.asResponse(), new ControlPlaneRefusal(413, "big", "too big"), clock);
    expect(nullSocketRes.writtenHeaders).toMatchObject({ connection: "close" });
    const nullSocketBody = JSON.parse(Buffer.concat(nullSocketRes.chunks).toString("utf8")) as {
      error: Record<string, unknown>;
    };
    expect("pauseIds" in nullSocketBody.error).toBe(false);

    const deadSocket = makeSocket(true);
    const deadRes = new FakeRes(deadSocket);
    sendRefusal(deadRes.asResponse(), new ControlPlaneRefusal(413, "big", "too big"), clock);
    expect(deadSocket.end).not.toHaveBeenCalled();
    expect(deadSocket.destroy).not.toHaveBeenCalled();

    const flushSocket = makeSocket(false);
    const flushRes = new FakeRes(flushSocket);
    sendRefusal(flushRes.asResponse(), new ControlPlaneRefusal(413, "big", "too big"), clock);
    expect(flushSocket.end).toHaveBeenCalledOnce();
    flushSocket.destroy.mockClear();
    flushSocket.emit("close");
    await clock.advance(seconds(3));
    expect(flushSocket.destroy).not.toHaveBeenCalled();

    const hungSocket = makeSocket(false);
    const hungRes = new FakeRes(hungSocket);
    hungRes.end = vi.fn();
    sendRefusal(hungRes.asResponse(), new ControlPlaneRefusal(413, "big", "too big"), clock);
    await clock.advance(seconds(2));
    expect(hungSocket.destroy).toHaveBeenCalledOnce();
  });

  it("does not call socket.end on finish or socket.destroy on grace when socket is already destroyed", async () => {
    const clock = new VirtualClock();
    const socket = makeSocket(false);
    const res = new FakeRes(socket);
    res.end = vi.fn();
    sendRefusal(res.asResponse(), new ControlPlaneRefusal(413, "big", "too big"), clock);
    socket.destroyed = true;
    res.emit("finish");
    expect(socket.end).not.toHaveBeenCalled();
    await clock.advance(seconds(2));
    expect(socket.destroy).not.toHaveBeenCalled();
  });
});

describe("control-plane ndjson streamOf", () => {
  it("sets application/x-ndjson, waits for drain, and removes drain/close listeners", async () => {
    const clock = new VirtualClock();
    const res = new FakeRes();
    res.writeReturns = false;
    const streaming = streamOf(res.asResponse(), clock, async (write) => {
      await write({ n: 1 });
      await write({ n: 2 });
    });
    expect(res.writtenHeaders).toStrictEqual({ "content-type": "application/x-ndjson" });
    expect(res.listenerCount("drain")).toBe(1);
    res.writeReturns = true;
    res.emit("drain");
    await streaming;
    expect(res.listenerCount("drain")).toBe(0);
    expect(res.listenerCount("close")).toBe(0);
    expect(Buffer.concat(res.chunks).toString("utf8")).toBe('{"n":1}\n{"n":2}\n');
  });

  it("destroys the stream on stall timeout or close while waiting for drain", async () => {
    const clock = new VirtualClock();
    const stalled = new FakeRes();
    stalled.writeReturns = false;
    const stallRun = streamOf(stalled.asResponse(), clock, async (write) => {
      await write({ n: 1 });
    });
    await clock.advance(seconds(60));
    await stallRun;
    expect(stalled.destroy).toHaveBeenCalledOnce();

    const closed = new FakeRes();
    closed.writeReturns = false;
    const closeRun = streamOf(closed.asResponse(), clock, async (write) => {
      await write({ n: 1 });
    });
    closed.emit("close");
    await closeRun;
    expect(closed.destroy).toHaveBeenCalledOnce();
  });
});

describe("control-plane failure answerFor", () => {
  it("maps generic AGBossError ('agboss') and plain Error to 500 control.failed with cause, and experiment codes to 400", () => {
    const plain = new Error("boom");
    expect(answerFor(plain)).toMatchObject({
      status: 500,
      code: "control.failed",
      message: "the request failed",
      cause: plain,
    });
    const generic = new AGBossError("internal");
    expect(answerFor(generic)).toMatchObject({
      status: 500,
      code: "control.failed",
      cause: generic,
    });
    for (const code of [
      "experiment.invalid",
      "experiment.invalid-weights",
      "experiment.too-many-variants",
    ]) {
      class ExpError extends AGBossError {
        static override readonly code = code;
      }
      expect(answerFor(new ExpError("bad")), code).toMatchObject({ status: 400, code });
    }
  });
});

describe("control-plane scope", () => {
  it("reports exact codes and messages for tenantOf, namedTenantOf, scopeOf, requireCapability, requireAllTenants, requireKeptRecords", () => {
    expect(() => tenantOf(makeRouteContext("tenantId=bad%0Aid", "all"))).toThrowError(
      expect.objectContaining({
        status: 400,
        code: "control.query-invalid",
        message: "tenantId is not a valid tenant id",
      }),
    );
    expect(() => tenantOf(makeRouteContext("tenantId=other", new Set(["acme"])))).toThrowError(
      expect.objectContaining({
        status: 403,
        code: "control.tenant-forbidden",
        message: "the caller may not act in this tenant",
      }),
    );
    expect(() => namedTenantOf(makeRouteContext("", "all"), "bad\nid")).toThrowError(
      expect.objectContaining({
        status: 400,
        code: "control.body-invalid",
        message: "tenantId is not a valid tenant id",
      }),
    );
    expect(() => namedTenantOf(makeRouteContext("", new Set(["acme"])), "other")).toThrowError(
      expect.objectContaining({
        status: 403,
        code: "control.tenant-forbidden",
        message: "the caller may not act in this tenant",
      }),
    );
    expect(() => scopeOf(makeRouteContext("allTenants=maybe", "all"))).toThrowError(
      expect.objectContaining({
        status: 400,
        code: "control.query-invalid",
        message: "allTenants is true or false",
      }),
    );
    expect(() => scopeOf(makeRouteContext("allTenants=true&tenantId=acme", "all"))).toThrowError(
      expect.objectContaining({
        status: 400,
        code: "control.query-invalid",
        message: "tenantId and allTenants exclude each other",
      }),
    );
    expect(() => scopeOf(makeRouteContext("allTenants=true", new Set(["acme"])))).toThrowError(
      expect.objectContaining({
        status: 403,
        code: "control.tenant-forbidden",
        message: "the caller may not act in every tenant",
      }),
    );
    expect(() => {
      requireAllTenants(makeRouteContext("", new Set(["acme"])));
    }).toThrowError(
      expect.objectContaining({
        status: 403,
        code: "control.tenant-forbidden",
        message: "the caller may not act in every tenant",
      }),
    );
    expect(() => {
      requireCapability(makeRouteContext("", "all", new Set(["viewer"])), "admin");
    }).toThrowError(
      expect.objectContaining({
        status: 403,
        code: "control.capability-forbidden",
        message: "the caller lacks this capability",
      }),
    );

    const ctxObj = {};
    markKeepsNoRecords(ctxObj);
    const app = asFixture<AnyTenantApp>({
      resolve: (token: unknown) => (token === ApplicationContext ? ctxObj : undefined),
    });
    expect(() => {
      requireKeptRecords(makeRouteContext("", "all", new Set(["viewer"]), app));
    }).toThrowError(
      expect.objectContaining({
        status: 409,
        code: "records.not-kept",
        message: "the application keeps no execution records (retention.executionRecords)",
      }),
    );
  });
});

describe("control-plane dry-run", () => {
  it("maps every thread status for interruptDryRun", async () => {
    const cases: readonly (readonly [ThreadStatus, string])[] = [
      [ThreadStatus.Running, "running"],
      [ThreadStatus.Pausing, "running"],
      [ThreadStatus.Paused, "paused"],
      [ThreadStatus.ExternallyPaused, "paused"],
      [ThreadStatus.DualPaused, "paused"],
      [ThreadStatus.Finished, "none"],
    ];
    for (const [toStatus, expected] of cases) {
      const app = asFixture<AnyTenantApp>({
        getStatusHistory: () => Promise.resolve([{ toStatus }]),
      });
      await expect(interruptDryRun(app, "t-1", { tenantId: "acme" }), toStatus).resolves.toEqual({
        dryRun: true,
        threadId: "t-1",
        tenantId: "acme",
        wouldAffect: expected,
      });
    }
  });

  it("reports pause.closed with exact message when missing, and omits undefined channel/expiresAt", async () => {
    const emptyApp = asFixture<AnyTenantApp>({
      listPauses: () => Promise.resolve({ items: [] }),
    });
    await expect(pauseDryRun(emptyApp, "p-1", { tenantId: "acme" }, {})).rejects.toMatchObject({
      status: 409,
      code: "pause.closed",
      message: "no open pause has this id in this tenant",
    });

    const openApp = asFixture<AnyTenantApp>({
      listPauses: () =>
        Promise.resolve({
          items: [
            {
              pauseKey: "pk",
              tenantId: "acme",
              target: "step",
              channel: undefined,
              expiresAt: undefined,
            },
          ],
        }),
    });
    const out = await pauseDryRun(openApp, "p-1", { tenantId: "acme" }, { reason: "x" });
    expect(out).toStrictEqual({
      dryRun: true,
      pauseKey: "pk",
      tenantId: "acme",
      target: "step",
      wouldChange: { reason: "x" },
    });
  });
});

describe("control-plane listener option validation and error handling", () => {
  const makeApp = (clock = new VirtualClock()) => {
    const write = vi.fn();
    const logger = { write };
    const pipeline = { taken: vi.fn(() => Promise.resolve(true)) };
    const app = asFixture<AnyTenantApp>({
      resolve: (token: unknown) => {
        if (token === Clock) return clock;
        if (token === Logger) return logger;
        if (token === LogPipeline) return pipeline;
        return undefined;
      },
    });
    return { app, clock, write, pipeline };
  };

  it("accepts maxBodySize: 1 and validates reflectionScoring limits", () => {
    const { app } = makeApp();
    const authenticator = {
      authenticate: () => Promise.resolve(ControlPlaneAuthResult.unauthenticated("no")),
    };
    expect(() =>
      controlPlaneHttpListener(app, { authenticator, maxBodySize: bytes(1) }),
    ).not.toThrow();
    for (const bad of [
      { defaultSpendUsd: 0 },
      { defaultSpendUsd: -1 },
      { defaultSpendUsd: Number.NaN },
      { defaultSpendUsd: Number.POSITIVE_INFINITY },
      { spendCeilingUsd: 0 },
    ]) {
      expect(() =>
        controlPlaneHttpListener(app, {
          authenticator,
          reflectionScoring: asFixture<ControlPlaneScoringLimits>(bad),
        }),
      ).toThrowError(ConfigError.Option);
    }
  });

  it("defaults missing req.method to GET, sends exact 404/405 errors, notifies host with cause, and destroys already-sent responses on 500", async () => {
    await import("../../../src/http/control-plane/routes.js");
    const { app, write } = makeApp();
    const onError = vi.fn();
    const seenOps: string[] = [];
    const authenticator = {
      authenticate: ({ operation }: { operation?: string }) => {
        seenOps.push(operation ?? "");
        return Promise.resolve(
          ControlPlaneAuthResult.authenticated({
            actor: { id: "alice" },
            roles: new Set(["viewer"]),
            allowedTenants: "all",
          }),
        );
      },
    };
    const auditKey = secret("AUDIT_KEY");
    const env = { AUDIT_KEY: "a".repeat(32) };
    const listener = controlPlaneHttpListener(app, {
      authenticator,
      base: "/control/v1",
      auditKey,
      env,
      onError,
    });

    const missingRes = new FakeRes();
    listener(new FakeReq({ url: "/other" }).asMessage(), missingRes.asResponse());
    await vi.waitFor(() => {
      expect(missingRes.ended).toBe(true);
    });
    expect(JSON.parse(Buffer.concat(missingRes.chunks).toString("utf8"))).toStrictEqual({
      ok: false,
      error: { code: "control.not-found", message: "no such route" },
    });

    const noMethodRes = new FakeRes();
    listener(new FakeReq({ url: "/control/v1/unknown" }).asMessage(), noMethodRes.asResponse());
    await vi.waitFor(() => {
      expect(noMethodRes.ended).toBe(true);
    });
    expect(seenOps[0]).toBe("GET /unknown");
    expect(noMethodRes.statusCode).toBe(404);
    expect(JSON.parse(Buffer.concat(noMethodRes.chunks).toString("utf8"))).toStrictEqual({
      ok: false,
      error: { code: "control.not-found", message: "no such route" },
    });

    const multiMethodRes = new FakeRes();
    listener(
      new FakeReq({ url: "/control/v1/experiments", method: "DELETE" }).asMessage(),
      multiMethodRes.asResponse(),
    );
    await vi.waitFor(() => {
      expect(multiMethodRes.ended).toBe(true);
    });
    expect(multiMethodRes.statusCode).toBe(405);
    expect(multiMethodRes.writtenHeaders.allow).toBe("GET, POST");

    const unauthListener = controlPlaneHttpListener(app, {
      authenticator: {
        authenticate: () => Promise.resolve(ControlPlaneAuthResult.unauthenticated("nope")),
      },
      base: "/control/v1",
      auditKey,
      env,
      onError,
    });
    const unauthRes = new FakeRes();
    unauthListener(
      new FakeReq({ url: "/control/v1/executions", method: "GET" }).asMessage(),
      unauthRes.asResponse(),
    );
    await vi.waitFor(() => {
      expect(unauthRes.ended).toBe(true);
    });
    expect(unauthRes.statusCode).toBe(401);
    expect(unauthRes.headers.has("x-request-id")).toBe(false);

    const streamOnError = vi.fn();
    const streamApp = asFixture<AnyTenantApp>({
      resolve: app.resolve.bind(app),
      watchExecution: () =>
        (async function* () {
          await Promise.resolve();
          yield* [];
        })(),
    });
    const streamListener = controlPlaneHttpListener(streamApp, {
      authenticator,
      base: "/control/v1",
      auditKey,
      env,
      onError: streamOnError,
    });
    const streamRes = new FakeRes();
    const streamReq = new FakeReq({
      url: "/control/v1/executions/e1/stream?tenantId=acme",
      method: "GET",
    });
    streamListener(streamReq.asMessage(), streamRes.asResponse());
    await vi.waitFor(() => {
      expect(streamRes.ended).toBe(true);
    });
    expect(streamRes.writeHead).toHaveBeenCalledTimes(1);
    expect(streamOnError).not.toHaveBeenCalled();

    const badMethodRes = new FakeRes();
    listener(
      new FakeReq({ url: "/control/v1/executions", method: "DELETE" }).asMessage(),
      badMethodRes.asResponse(),
    );
    await vi.waitFor(() => {
      expect(badMethodRes.ended).toBe(true);
    });
    expect(badMethodRes.statusCode).toBe(405);
    expect(badMethodRes.writtenHeaders.allow).toBe("GET");
    expect(JSON.parse(Buffer.concat(badMethodRes.chunks).toString("utf8"))).toStrictEqual({
      ok: false,
      error: {
        code: "control.method-not-allowed",
        message: "this route does not take this method",
      },
    });

    const boom = new Error("explode");
    const failingListener = controlPlaneHttpListener(app, {
      authenticator: {
        authenticate: () => {
          throw boom;
        },
      },
      base: "/control/v1",
      auditKey,
      env,
      onError,
    });
    const badTargetRes = new FakeRes();
    failingListener(new FakeReq({ url: "//bad" }).asMessage(), badTargetRes.asResponse());
    await vi.waitFor(() => {
      expect(badTargetRes.ended).toBe(true);
    });
    expect(badTargetRes.statusCode).toBe(400);

    const cause = new Error("root cause");
    const sentRes = new FakeRes();
    sentRes.headersSent = true;
    const refApp = asFixture<AnyTenantApp>({
      resolve: app.resolve.bind(app),
      listExecutions: () => {
        throw new ControlPlaneRefusal(500, "control.failed", "fail", { cause });
      },
    });
    const refListener = controlPlaneHttpListener(refApp, {
      authenticator,
      base: "/control/v1",
      auditKey,
      env,
      onError,
    });
    refListener(
      new FakeReq({ url: "/control/v1/executions", method: "GET" }).asMessage(),
      sentRes.asResponse(),
    );
    await vi.waitFor(() => {
      expect(sentRes.destroy).toHaveBeenCalledOnce();
    });
    expect(onError).toHaveBeenCalledWith(cause, expect.anything());
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "control.failed",
        message: "a control-plane request failed",
      }),
    );
  });
});
