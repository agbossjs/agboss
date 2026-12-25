/**
 * #1626 (AC3, AC4): the changing routes — each asks its capability and its tenant, the actor is the principal's whatever
 * the body says, a body with a field the route does not take is refused, and each change leaves one audit entry.
 */
import { EventEmitter } from "node:events";
import { IncomingMessage, request, ServerResponse } from "node:http";
import { connect, Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import { seconds, Timeout } from "../../../src/units/index.js";
import {
  bearerAuthenticator,
  fakeApp,
  get,
  post,
  serve,
  TOKENS,
  type FakeApp,
  type ServedWithConnections,
} from "./listener-fixture.js";

let fake: FakeApp;
let served: ServedWithConnections;
beforeEach(async () => {
  fake = fakeApp();
  served = await serve(fake);
});
afterEach(async () => {
  await served.stop();
});

const ALICE = { id: "sre-alice", orgId: "ops" };
const only = (method: string) => fake.calls.filter((call) => call.method === method);

describe("#1626: the roles and the changing routes", () => {
  const ROUTES: readonly [path: string, body: object, allowed: readonly (keyof typeof TOKENS)[]][] =
    [
      ["/control/v1/pauses/p1/answer", { decision: { ok: true } }, ["operator", "admin"]],
      ["/control/v1/pauses/p1/reassign", { assignees: ["a"] }, ["operator", "admin"]],
      ["/control/v1/pauses/p1/timeout", { clear: true }, ["operator", "admin"]],
      ["/control/v1/threads/t1/cancel", {}, ["operator", "admin"]],
      ["/control/v1/threads/t1/stop", {}, ["operator", "admin"]],
      ["/control/v1/threads/t1/pause", {}, ["operator", "admin"]],
      ["/control/v1/threads/t1/unpause", {}, ["operator", "admin"]],
      ["/control/v1/threads/t1/steer", { instruction: "be brief" }, ["operator", "admin"]],
      ["/control/v1/holds/lift", { all: true }, ["operator", "admin"]],
      ["/control/v1/holds/cancel", { all: true }, ["operator", "admin"]],
      ["/control/v1/schedules/nightly/pause", {}, ["operator", "admin"]],
      ["/control/v1/schedules/nightly/resume", {}, ["operator", "admin"]],
      ["/control/v1/schedules/nightly/trigger", {}, ["operator", "admin"]],
      ["/control/v1/executions/e1/feedback", { score: 1, kind: "k" }, ["operator", "admin"]],
      [
        "/control/v1/outbound-calls/c1/settle",
        { outcome: "executed", reason: "in the books" },
        ["operator", "admin"],
      ],
      ["/control/v1/executions/export", { tenantId: "acme" }, ["operator", "admin"]],
      ["/control/v1/snapshots/activate", { buildId: "b" }, ["admin"]],
      ["/control/v1/erase", { selection: { tenantId: "acme", ownerId: "u" } }, ["eraser", "admin"]],
      ["/control/v1/erase/j1/cancel", {}, ["eraser", "admin"]],
    ];

  it.each(ROUTES)(
    "%s runs for exactly the roles that hold its capability",
    async (path, body, allowed) => {
      fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "default" } });
      fake.outcomes.set("listSchedules", [
        { name: "nightly", tenantId: "default", enabled: true, isErased: false },
      ]);
      for (const role of ["viewer", "operator", "eraser", "admin"] as const) {
        const before = fake.calls.length;
        const answer = await post(served, path, TOKENS[role], body);
        if (allowed.includes(role)) expect([answer.status, role]).toEqual([200, role]);
        else {
          expect([answer.status, role]).toEqual([403, role]);
          expect(answer.body.error?.code).toBe("control.capability-forbidden");
          expect(fake.calls).toHaveLength(before);
        }
      }
    },
  );

  it("refuses every change without credentials, and a body that is not JSON before it runs anything", async () => {
    for (const [path] of ROUTES) expect((await post(served, path, undefined)).status).toBe(401);
    expect(
      (await post(served, "/control/v1/threads/t1/cancel", TOKENS.admin, "{nope")).body.error?.code,
    ).toBe("control.body-invalid");
    expect((await post(served, "/control/v1/threads/t1/cancel", TOKENS.admin, "[1]")).status).toBe(
      400,
    );
    expect((await post(served, "/control/v1/threads/t1/cancel", TOKENS.admin, "null")).status).toBe(
      400,
    );
    expect(fake.calls).toEqual([]);
  });

  it("enforces the default 256 KB body bound and rejects oversized Content-Length upfront", async () => {
    const max = 256 * 1024;
    const overhead = JSON.stringify({ reason: "" }).length;
    const fits = JSON.stringify({ reason: "x".repeat(max - overhead) });
    expect(Buffer.byteLength(fits)).toBe(max);
    expect((await post(served, "/control/v1/threads/t1/cancel", TOKENS.admin, fits)).status).toBe(
      200,
    );
    const over = JSON.stringify({ reason: "x".repeat(max - overhead + 1) });
    expect(Buffer.byteLength(over)).toBe(max + 1);
    expect((await post(served, "/control/v1/threads/t1/cancel", TOKENS.admin, over)).status).toBe(
      413,
    );
    // Oversized declared Content-Length: client gets 413 + Connection: close, server stops reading, socket closes
    const declared = await new Promise<{
      status: number;
      connection: string | undefined;
      closed: boolean;
    }>((resolve, reject) => {
      const req = request(
        `${served.origin}/control/v1/threads/t1/cancel`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKENS.admin}`,
            "content-type": "application/json",
            "content-length": String(max * 40),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const closeTimer = setTimeout(() => {
              resolve({
                status: res.statusCode ?? 0,
                connection: res.headers.connection,
                closed: res.socket.destroyed,
              });
            }, 200);
            res.socket.once("close", () => {
              clearTimeout(closeTimer);
              resolve({
                status: res.statusCode ?? 0,
                connection: res.headers.connection,
                closed: true,
              });
            });
          });
        },
      );
      req.on("error", reject);
      req.write("{}");
    });
    expect(declared).toEqual({ status: 413, connection: "close", closed: true });

    // Chunked body without Content-Length: server rejects with 413 + Connection: close and stops reading
    const chunked = await new Promise<{
      status: number;
      connection: string | undefined;
      closed: boolean;
    }>((resolve, reject) => {
      const req = request(
        `${served.origin}/control/v1/threads/t1/cancel`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKENS.admin}`,
            "content-type": "application/json",
            "transfer-encoding": "chunked",
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => {
            const closeTimer = setTimeout(() => {
              resolve({
                status: res.statusCode ?? 0,
                connection: res.headers.connection,
                closed: res.socket.destroyed,
              });
            }, 200);
            res.socket.once("close", () => {
              clearTimeout(closeTimer);
              resolve({
                status: res.statusCode ?? 0,
                connection: res.headers.connection,
                closed: true,
              });
            });
          });
        },
      );
      req.on("error", () => {
        // expected when server destroys socket after sending 413
      });
      req.write(`{"reason":"${"a".repeat(max + 1024)}"}`);
    });
    expect(chunked).toEqual({ status: 413, connection: "close", closed: true });

    // Next request on a fresh connection works normally
    expect((await post(served, "/control/v1/threads/t1/cancel", TOKENS.admin, {})).status).toBe(
      200,
    );
    expect(only("cancel")).toHaveLength(2);
  });

  it("413 half-closes cleanly for a slow reader and destroys a stalled socket within a bounded time", async () => {
    const max = 256 * 1024;
    // Slow reader with body still arriving: pauses reading briefly, still gets full 413 + Connection: close, then EOF
    const raw = await new Promise<{ text: string; closed: boolean }>((resolve, reject) => {
      const url = new URL(served.origin);
      const socket = connect(Number(url.port), url.hostname, () => {
        socket.write(
          `POST /control/v1/threads/t1/cancel HTTP/1.1\r\n` +
            `Host: ${url.host}\r\n` +
            `Authorization: Bearer ${TOKENS.admin}\r\n` +
            `Content-Type: application/json\r\n` +
            `Content-Length: ${String(max * 10)}\r\n\r\n` +
            `{"reason":"`,
        );
        socket.pause();
        setTimeout(() => {
          socket.resume();
        }, 100);
      });
      let text = "";
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      socket.on("error", () => {
        // tolerate reset if server forcibly closes after streaming continues
        resolve({ text, closed: true });
      });
      socket.on("close", () => {
        resolve({ text, closed: true });
      });
      setTimeout(() => {
        socket.destroy();
        reject(new Error("socket did not close in time"));
      }, 5_000).unref();
    });
    expect(raw.text).toContain("HTTP/1.1 413");
    expect(raw.text.toLowerCase()).toContain("connection: close");
    expect(raw.text).toContain("control.body-too-large");
    expect(raw.closed).toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await served.connections()).toBe(0);

    // Peer keeps its write side open after receiving 413: clock advance destroys the server socket cleanly
    const stalled = await new Promise<{ text: string; connections: number }>((resolve, reject) => {
      const url = new URL(served.origin);
      let text = "";
      let done = false;
      const socket = connect({ port: Number(url.port), host: url.hostname, allowHalfOpen: true });
      const finish = (connections: number): void => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve({ text, connections });
      };
      socket.on("connect", () => {
        socket.write(
          `POST /control/v1/threads/t1/cancel HTTP/1.1\r\n` +
            `Host: ${url.host}\r\n` +
            `Authorization: Bearer ${TOKENS.admin}\r\n` +
            `Content-Type: application/json\r\n` +
            `Content-Length: ${String(max * 10)}\r\n\r\n`,
        );
      });
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
        if (!done && text.includes("control.body-too-large")) {
          // Keep pushing bytes on the half-open socket, then advance clock so the server destroys it.
          socket.write('{"reason":"more-data"}');
          void fake.clock
            .advance(seconds(2))
            .then(() => served.connections())
            .then(finish, reject);
        }
      });
      socket.on("error", () => {
        void served.connections().then(finish, reject);
      });
      socket.on("close", () => {
        void served.connections().then(finish, reject);
      });
    });
    expect(stalled.text).toContain("HTTP/1.1 413");
    expect(stalled.connections).toBe(0);
    expect(await served.connections()).toBe(0);
  });

  it("settles and writes an audit outcome when the request closes without end or error", async () => {
    const reqSocket = new Socket();
    const req = new IncomingMessage(reqSocket);
    req.method = "POST";
    req.url = "/control/v1/threads/t1/cancel";
    req.headers = {
      authorization: `Bearer ${TOKENS.admin}`,
      "content-type": "application/json",
    };
    req.rawHeaders = [
      "Authorization",
      `Bearer ${TOKENS.admin}`,
      "Content-Type",
      "application/json",
    ];
    const res = new ServerResponse(req);
    res.assignSocket(reqSocket);
    const resEmitter: EventEmitter = res;
    let closeListenerAttached = false;
    req.on("newListener", (event) => {
      if (event === "close" && !closeListenerAttached) {
        closeListenerAttached = true;
        setImmediate(() => {
          req.emit("close");
          res.destroy();
        });
      }
    });
    const settled = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `listener hung (closeListener=${String(closeListenerAttached)}, headersSent=${String(res.headersSent)}, lines=${JSON.stringify(fake.lines.map((l) => [l.code, l.attributes]))})`,
          ),
        );
      }, 1_000);
      timer.unref();
      const check = (): void => {
        const outcome = fake.lines.find(
          (line) => line.code === "control.audit" && line.attributes?.phase === "outcome",
        );
        if (outcome !== undefined) {
          clearTimeout(timer);
          resolve();
        }
      };
      resEmitter.once("finish", () => {
        res.destroy();
        setImmediate(check);
      });
      resEmitter.once("close", () => {
        setImmediate(check);
      });
      const interval = setInterval(check, 20);
      interval.unref();
      resEmitter.once("close", () => {
        clearInterval(interval);
      });
    });

    const listener = controlPlaneHttpListener(fake.app, {
      authenticator: bearerAuthenticator(),
    });
    listener(req, res);
    await settled;
    const outcome = fake.lines.find(
      (line) => line.code === "control.audit" && line.attributes?.phase === "outcome",
    );
    expect(outcome?.attributes).toMatchObject({
      phase: "outcome",
      outcome: "refused",
      errorCode: "control.body-invalid",
    });
  });

  it("refuses a body over its bound with 413, and takes a body at it", async () => {
    await served.stop();
    served = await serve(fake, { maxBodySize: 40 as never });
    const fits = JSON.stringify({ reason: "x".repeat(40 - 13) });
    expect(fits).toHaveLength(40);
    expect((await post(served, "/control/v1/threads/t1/cancel", TOKENS.admin, fits)).status).toBe(
      200,
    );
    const over = JSON.stringify({ reason: "x".repeat(40 - 12) });
    expect((await post(served, "/control/v1/threads/t1/cancel", TOKENS.admin, over)).status).toBe(
      413,
    );
    expect(only("cancel")).toHaveLength(1);
  });

  it("requires a JSON body: any other content type, or none, is 415 before the body is read", async () => {
    for (const headers of [
      { "content-type": "text/plain" },
      { "content-type": "application/x-www-form-urlencoded" },
      { "content-type": "application/jsonx" },
      {},
    ]) {
      const response = await fetch(`${served.origin}/control/v1/threads/t1/cancel`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKENS.admin}`,
          ...(headers as Record<string, string>),
        },
        body: "{}",
      });
      expect([
        response.status,
        ((await response.json()) as { error: { code: string } }).error.code,
      ]).toEqual([415, "control.content-type"]);
    }
    for (const type of [
      "application/json",
      "Application/JSON; charset=utf-8",
      "application/json ;x=1",
    ]) {
      const response = await fetch(`${served.origin}/control/v1/threads/t1/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKENS.admin}`, "content-type": type },
        body: "{}",
      });
      expect(response.status).toBe(200);
    }
    expect(only("cancel")).toHaveLength(3);
  });

  it("is 405 for a GET of a change and 403 for a tenant the caller does not reach", async () => {
    expect((await get(served, "/control/v1/threads/t1/cancel", TOKENS.admin)).status).toBe(405);
    for (const [path, body] of [
      ["/control/v1/pauses/p1/answer", { decision: { ok: true }, tenantId: "other" }],
      ["/control/v1/pauses/p1/reassign", { assignees: ["a"], tenantId: "other" }],
      ["/control/v1/pauses/p1/timeout", { clear: true, tenantId: "other" }],
      ["/control/v1/threads/t1/cancel", { tenantId: "other" }],
      ["/control/v1/threads/t1/stop", { tenantId: "other" }],
      ["/control/v1/threads/t1/pause", { tenantId: "other" }],
      ["/control/v1/threads/t1/unpause", { tenantId: "other" }],
      ["/control/v1/threads/t1/steer", { instruction: "go", tenantId: "other" }],
      ["/control/v1/holds/lift", { all: true, tenantId: "other" }],
      ["/control/v1/holds/cancel", { all: true, tenantId: "other" }],
      ["/control/v1/executions/e1/feedback", { score: 1, kind: "k", tenantId: "other" }],
      [
        "/control/v1/outbound-calls/c1/settle",
        { outcome: "executed", reason: "r", tenantId: "other" },
      ],
      ["/control/v1/executions/export", { tenantId: "other" }],
    ] as const) {
      const answer = await post(served, path, TOKENS.acme, body);
      expect([answer.status, answer.body.error?.code, path]).toEqual([
        403,
        "control.tenant-forbidden",
        path,
      ]);
    }
    expect(
      (await post(served, "/control/v1/holds/lift", TOKENS.acme, { allTenants: true })).status,
    ).toBe(403);
    expect(
      (await post(served, "/control/v1/holds/lift", TOKENS.acme, { tenantId: 7 })).status,
    ).toBe(400);
    expect(fake.calls).toEqual([]);
  });
});

describe("#1626: the actor is the principal's", () => {
  it("refuses a body that names an actor, on every route, and passes the principal's to the application", async () => {
    for (const path of [
      "/control/v1/threads/t1/cancel",
      "/control/v1/pauses/p1/answer",
      "/control/v1/holds/lift",
      "/control/v1/erase",
    ])
      expect(
        (await post(served, path, TOKENS.admin, { actor: { id: "spoof" } })).body.error?.code,
      ).toBe("control.body-invalid");
    expect(fake.calls).toEqual([]);
    await post(served, "/control/v1/threads/t1/cancel", TOKENS.admin, {
      reason: "r",
      anyOwner: true,
    });
    expect(only("cancel")[0]?.args).toEqual(["t1", { reason: "r", anyOwner: true, actor: ALICE }]);
  });

  it("rejects an expected actor that is not the principal before anything runs", async () => {
    const spoof = await post(
      served,
      "/control/v1/threads/t1/steer",
      TOKENS.admin,
      { instruction: "x" },
      { "x-agboss-expected-actor": "someone-else" },
    );
    expect(spoof).toMatchObject({
      status: 403,
      body: { error: { code: "control.actor-mismatch" } },
    });
    expect(fake.calls).toEqual([]);
  });
});

describe("#1626: pauses", () => {
  it("answers, reassigns and moves a deadline as the principal, and refuses an ownerId on all three: the operator is always the one recorded", async () => {
    await post(served, "/control/v1/pauses/p1/answer", TOKENS.admin, {
      decision: { ok: true },
      includeRecord: true,
      tenantId: "acme",
    });
    expect(only("resume").map((call) => call.args)).toEqual([
      [
        { pauseId: "p1", decision: { ok: true } },
        { tenantId: "acme", actor: ALICE, includeRecord: true },
      ],
    ]);
    for (const [verb, body] of [
      ["answer", { reply: "yes", ownerId: "u-1" }],
      ["reassign", { assignees: ["a"], ownerId: "u-1" }],
      ["timeout", { clear: true, ownerId: "u-1" }],
    ] as const)
      expect(await post(served, `/control/v1/pauses/p2/${verb}`, TOKENS.admin, body)).toMatchObject(
        {
          status: 400,
          body: { error: { code: "control.body-invalid" } },
        },
      );
    expect(fake.calls.map((call) => call.method)).toEqual(["resume"]);
    for (const body of [{}, { decision: 1, reply: "x" }])
      expect((await post(served, "/control/v1/pauses/p1/answer", TOKENS.admin, body)).status).toBe(
        400,
      );
    expect(
      (await post(served, "/control/v1/pauses/p1/answer", TOKENS.admin, { reply: 3 })).status,
    ).toBe(400);
  });

  it("reassigns and changes a deadline, and says what a dry run would change without writing", async () => {
    await post(served, "/control/v1/pauses/p1/reassign", TOKENS.operator, {
      assignees: ["a", "b"],
      target: "t",
      channel: "c",
      timeout: 60000,
      reason: "why",
    });
    await post(served, "/control/v1/pauses/p1/timeout", TOKENS.operator, {
      timeout: 5000,
      reason: "r",
    });
    await post(served, "/control/v1/pauses/p1/timeout", TOKENS.operator, { clear: true });
    const caller = { actor: { id: "sre-olga" } };
    expect(only("reassignPause")[0]?.args).toEqual([
      {
        pauseId: "p1",
        assignees: ["a", "b"],
        target: "t",
        channel: "c",
        timeout: 60000,
        reason: "why",
      },
      caller,
    ]);
    expect(only("setPauseTimeout").map((call) => call.args)).toEqual([
      [{ pauseId: "p1", timeout: 5000, reason: "r" }, caller],
      [{ pauseId: "p1", timeout: Timeout.None }, caller],
    ]);
    for (const body of [
      {},
      { timeout: 1, clear: true },
      { timeout: -1 },
      { timeout: "soon" },
      { clear: "yes" },
    ])
      expect(
        (await post(served, "/control/v1/pauses/p1/timeout", TOKENS.operator, body)).status,
      ).toBe(400);
    expect(
      (await post(served, "/control/v1/pauses/p1/reassign", TOKENS.operator, { assignees: [1] }))
        .status,
    ).toBe(400);
    expect(
      (await post(served, "/control/v1/pauses/p1/reassign", TOKENS.operator, { assignees: "a" }))
        .status,
    ).toBe(400);
    fake.calls.length = 0;
    fake.outcomes.set("listPauses", {
      items: [
        {
          pauseKey: "k1",
          tenantId: "default",
          target: "t",
          channel: "c",
          assignees: ["z"],
          expiresAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const dry = await post(served, "/control/v1/pauses/p1/timeout", TOKENS.operator, {
      timeout: 5000,
      dryRun: true,
    });
    expect(dry.body.data).toEqual({
      dryRun: true,
      pauseKey: "k1",
      tenantId: "default",
      target: "t",
      channel: "c",
      assignees: ["z"],
      expiresAt: "2026-01-01T00:00:00.000Z",
      wouldChange: { timeout: 5000 },
    });
    expect(fake.calls.map((call) => call.method)).toEqual(["listPauses"]);
    expect(fake.calls[0]?.args).toEqual([
      { pauseId: "p1", includePauseIds: true, status: "pending", limit: 1 },
    ]);
    fake.outcomes.set("listPauses", { items: [] });
    expect(
      (await post(served, "/control/v1/pauses/p1/reassign", TOKENS.operator, { dryRun: true }))
        .status,
    ).toBe(409);
  });
});

describe("#1626, #1520: a pause for a group", () => {
  const reassign = (body: object) =>
    post(served, "/control/v1/pauses/p1/reassign", TOKENS.operator, body);

  it("is reassigned to persons and declared groups, as the application takes them", async () => {
    expect((await reassign({ assignees: ["ann", { group: "C-1" }] })).status).toBe(200);
    expect(only("reassignPause")[0]?.args).toEqual([
      { pauseId: "p1", assignees: ["ann", { group: "C-1" }] },
      { actor: { id: "sre-olga" } },
    ]);
  });

  it.each([
    ["an organisation", { id: "ann", orgId: "acme" }],
    ["a group's organisation", { group: "C-1", orgId: "acme" }],
    ["a person as an object", { id: "ann" }],
    ["a group that is no text", { group: 1 }],
    ["nothing", {}],
    ["null", null],
    ["a list", ["ann"]],
  ])("an assignee that names %s is refused, and nothing is asked", async (_what, assignee) => {
    const answer = await reassign({ assignees: [assignee] });
    expect([answer.status, answer.body.error?.code]).toEqual([400, "control.body-invalid"]);
    expect(fake.calls).toEqual([]);
  });

  it("a dry run shows its groups and its organisation, and the groups it would be for", async () => {
    const pause = {
      pauseKey: "k1",
      tenantId: "default",
      target: "t",
      assigneeGroups: ["C-1"],
      assigneeOrgId: "acme",
    };
    fake.outcomes.set("listPauses", { items: [pause] });
    const dry = await reassign({ assignees: [{ group: "C-2" }], dryRun: true });
    expect(dry.body.data).toEqual({
      ...pause,
      dryRun: true,
      wouldChange: { assignees: [{ group: "C-2" }] },
    });
  });
});

describe("#1626: threads, holds, feedback, builds", () => {
  it("stops, pauses, unpauses and steers as the principal", async () => {
    await post(served, "/control/v1/threads/t1/stop", TOKENS.operator, {
      mode: "immediate",
      ownerId: "u",
    });
    await post(served, "/control/v1/threads/t1/pause", TOKENS.operator, {
      mode: "after-step",
      reason: "r",
    });
    await post(served, "/control/v1/threads/t1/unpause", TOKENS.operator, { includeRecord: true });
    await post(served, "/control/v1/threads/t1/steer", TOKENS.operator, {
      instruction: "go",
      agent: "a",
      unpause: true,
      ownerId: "u",
      tenantId: "acme",
    });
    const actor = { id: "sre-olga" };
    expect(fake.calls.map((call) => [call.method, call.args])).toEqual([
      ["stop", ["t1", { ownerId: "u", mode: "immediate", actor }]],
      ["pause", ["t1", { reason: "r", mode: "after-step", actor }]],
      ["unpause", ["t1", { includeRecord: true, actor }]],
      [
        "steer",
        [
          "t1",
          { tenantId: "acme", actor, instruction: "go", ownerId: "u", agent: "a", unpause: true },
        ],
      ],
    ]);
    expect((await post(served, "/control/v1/threads/t1/steer", TOKENS.operator, {})).status).toBe(
      200,
    );
    expect(only("steer")[1]?.args[1]).toMatchObject({ instruction: "" });
    expect(
      (await post(served, "/control/v1/threads/t1/steer", TOKENS.operator, { instruction: 4 }))
        .status,
    ).toBe(400);
    expect(
      (await post(served, "/control/v1/threads/t1/cancel", TOKENS.operator, { anyOwner: "yes" }))
        .status,
    ).toBe(400);
    expect(
      (await post(served, "/control/v1/threads/t1/cancel", TOKENS.operator, { reason: 1 })).status,
    ).toBe(400);
  });

  it("says what a dry run of an interrupt would affect, and cancels nothing", async () => {
    fake.outcomes.set("getStatusHistory", [{ toStatus: "paused" }]);
    const dry = await post(served, "/control/v1/threads/t1/cancel", TOKENS.operator, {
      dryRun: true,
    });
    expect(dry.body.data).toEqual({
      dryRun: true,
      threadId: "t1",
      tenantId: "default",
      wouldAffect: "paused",
    });
    fake.outcomes.set("getStatusHistory", [{ toStatus: "running" }, { toStatus: "finished" }]);
    expect(
      (await post(served, "/control/v1/threads/t1/stop", TOKENS.operator, { dryRun: true })).body
        .data,
    ).toMatchObject({ wouldAffect: "none" });
    fake.outcomes.set("getStatusHistory", []);
    expect(
      (await post(served, "/control/v1/threads/t1/stop", TOKENS.operator, { dryRun: true })).body
        .data,
    ).toMatchObject({ wouldAffect: "none" });
    fake.outcomes.set("getStatusHistory", [{ toStatus: "pausing" }]);
    expect(
      (await post(served, "/control/v1/threads/t1/stop", TOKENS.operator, { dryRun: true })).body
        .data,
    ).toMatchObject({ wouldAffect: "running" });
    expect(only("cancel")).toEqual([]);
    expect(only("stop")).toEqual([]);
  });

  it("lifts and cancels held executions by their selection, in a scope", async () => {
    await post(served, "/control/v1/holds/lift", TOKENS.operator, {
      reason: "no-compatible-build",
      heldByBuildId: "b",
      executionId: "e",
      threadId: "t",
      limit: 5,
      operatorReason: "ok",
      dryRun: true,
      tenantId: "acme",
    });
    await post(served, "/control/v1/holds/cancel", TOKENS.operator, {
      all: true,
      allTenants: true,
    });
    expect(only("liftHold")[0]?.args).toEqual([
      {
        reason: "no-compatible-build",
        heldByBuildId: "b",
        executionId: "e",
        threadId: "t",
        limit: 5,
        operatorReason: "ok",
        dryRun: true,
        tenantId: "acme",
        actor: { id: "sre-olga" },
      },
    ]);
    expect(only("cancelHeld")[0]?.args).toEqual([{ allTenants: true, actor: { id: "sre-olga" } }]);
    expect(
      (await post(served, "/control/v1/holds/lift", TOKENS.operator, { all: true, limit: "5" }))
        .status,
    ).toBe(400);
    expect(
      (await post(served, "/control/v1/holds/lift", TOKENS.operator, { all: true, dryRun: "yes" }))
        .status,
    ).toBe(400);
    expect(
      (
        await post(served, "/control/v1/holds/lift", TOKENS.operator, {
          all: true,
          tenantId: "a",
          allTenants: true,
        })
      ).status,
    ).toBe(400);
  });

  it("records feedback on the execution of the path, in the tenant", async () => {
    await post(served, "/control/v1/executions/e%2F1/feedback", TOKENS.operator, {
      score: 0.5,
      kind: "k",
      tags: ["t"],
      comment: "c",
      outcome: "o",
      tenantId: "acme",
    });
    expect(only("recordFeedback")[0]?.args).toEqual([
      {
        score: 0.5,
        kind: "k",
        tags: ["t"],
        comment: "c",
        outcome: "o",
        tenantId: "acme",
        executionId: "e/1",
      },
    ]);
    expect(
      (
        await post(served, "/control/v1/executions/e1/feedback", TOKENS.operator, {
          executionId: "other",
        })
      ).status,
    ).toBe(400);
  });

  it("#1843: settles the outbound call of the path as the principal, in the tenant, and takes no actor", async () => {
    await post(served, "/control/v1/outbound-calls/key%2F1/settle", TOKENS.operator, {
      outcome: "executed",
      result: { paid: "p-1" },
      reason: "in the books",
      tenantId: "acme",
    });
    expect(only("settleOutboundCall").map((call) => call.args)).toEqual([
      [
        {
          outcome: "executed",
          result: { paid: "p-1" },
          reason: "in the books",
          tenantId: "acme",
          id: "key/1",
          actor: { id: "sre-olga" },
        },
      ],
    ]);
    const forged = await post(served, "/control/v1/outbound-calls/c1/settle", TOKENS.operator, {
      outcome: "executed",
      reason: "in the books",
      actor: { id: "somebody-else" },
    });
    expect([forged.status, forged.body.error?.code]).toEqual([400, "control.body-invalid"]);
    expect(only("settleOutboundCall")).toHaveLength(1);
  });

  it("activates a build for a caller of every tenant only, and says what a dry run would do", async () => {
    const acme = await post(served, "/control/v1/snapshots/activate", TOKENS.acme, {
      buildId: "b",
    });
    expect(acme.status).toBe(403);
    await post(served, "/control/v1/snapshots/activate", TOKENS.admin, {
      buildId: "b",
      dryRun: true,
    });
    await post(served, "/control/v1/snapshots/activate", TOKENS.admin, { buildId: "c" });
    expect(only("activateBuild").map((call) => call.args)).toEqual([
      [{ buildId: "b", dryRun: true }],
      [{ buildId: "c" }],
    ]);
    expect(
      (await post(served, "/control/v1/snapshots/activate", TOKENS.admin, {})).body.error?.code,
    ).toBe("control.body-invalid");
    expect(
      (await post(served, "/control/v1/snapshots/activate", TOKENS.admin, { buildId: 1 })).status,
    ).toBe(400);
  });
});

describe("#1626: export", () => {
  const record = (id: string) => ({ executionId: id, tenantId: "acme" });

  it("streams one tenant's kept executions as JSON lines, for an operator of it", async () => {
    fake.outcomes.set("history", [record("e1"), record("e2")]);
    const answer = await post(served, "/control/v1/executions/export", TOKENS.acme, {
      tenantId: "acme",
      since: "2026-01-01",
      until: "2026-02-01",
      includeRunning: true,
      workflow: "w",
    });
    expect(answer.headers.get("content-type")).toBe("application/x-ndjson");
    const lines = (answer.body.data as string)
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line));
    expect(lines).toEqual([
      { kind: "agboss.execution-record", schema: 1, ...record("e1") },
      { kind: "agboss.execution-record", schema: 1, ...record("e2") },
    ]);
    expect(only("history.query")[0]?.args[0]).toMatchObject({
      tenantId: "acme",
      workflow: "w",
      from: new Date("2026-01-01"),
      to: new Date("2026-02-01"),
    });
    expect(
      (await post(served, "/control/v1/executions/export", TOKENS.acme, { tenantId: "other" }))
        .status,
    ).toBe(403);
    expect(
      (
        await post(served, "/control/v1/executions/export", TOKENS.acme, {
          tenantId: "acme",
          since: "yesterday",
        })
      ).status,
    ).toBe(400);
  });

  it("exports every tenant's only for an admin", async () => {
    expect(
      (await post(served, "/control/v1/executions/export", TOKENS.operator, { allTenants: true }))
        .body.error?.code,
    ).toBe("control.capability-forbidden");
    expect(
      (await post(served, "/control/v1/executions/export", TOKENS.acme, { allTenants: true }))
        .status,
    ).toBe(403);
    const all = await post(served, "/control/v1/executions/export", TOKENS.admin, {
      allTenants: true,
    });
    expect(all.status).toBe(200);
    expect(only("history.query")[0]?.args[0]).toMatchObject({ tenantId: undefined });
  });

  it("ends a stream that fails after its first line with a last line that says so, naming nothing", async () => {
    let calls = 0;
    const history = {
      query: () =>
        calls++ === 0
          ? Promise.resolve({ items: [record("e1")], nextCursor: "n" })
          : Promise.reject(new Error("db password")),
    };
    const resolve = fake.app.resolve.bind(fake.app);
    Object.assign(fake.app, {
      resolve: (token: unknown) =>
        typeof token === "function" && token.name === "ExecutionHistoryRepository"
          ? history
          : resolve(token as never),
    });
    const answer = await post(served, "/control/v1/executions/export", TOKENS.admin, {
      allTenants: true,
    });
    const lines = (answer.body.data as string).trim().split("\n");
    expect(JSON.parse(lines.at(-1) ?? "")).toEqual({
      kind: "error",
      code: "control.stream-failed",
    });
    expect(lines).toHaveLength(2);
    expect(answer.body.data as string).not.toContain("password");
  });

  it("is an ordinary refusal when it fails before its first line", async () => {
    const history = { query: () => Promise.reject(new Error("db password")) };
    const resolve = fake.app.resolve.bind(fake.app);
    Object.assign(fake.app, {
      resolve: (token: unknown) =>
        typeof token === "function" && token.name === "ExecutionHistoryRepository"
          ? history
          : resolve(token as never),
    });
    const answer = await post(served, "/control/v1/executions/export", TOKENS.admin, {
      allTenants: true,
    });
    expect(answer).toMatchObject({ status: 500, body: { error: { code: "control.failed" } } });
  });
});
