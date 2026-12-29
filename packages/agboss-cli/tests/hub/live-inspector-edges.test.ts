/**
 * #1613 AC4 — the live inspector's edges: what it refuses and with which words, who may ask (the token, the `Host`, the
 * method), the paths it knows, the picker's list and its refusals, what it passes to the stream it serves, and how it
 * starts and stops.
 */
import { request, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
  type ExecutionTimelineEvent,
} from "@agboss/core";
import { openExecutionStream, type OpenedExecutionStream } from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { SqliteStreamApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/stream.application.js";
import {
  sameToken,
  startInspector,
  tokenOf,
  type ExecutionLister,
  type Inspector,
} from "../../src/live/inspector.js";

const CWD = mkdtempSync(join(tmpdir(), "agboss-inspector-edges-"));
const TREE = { tenantId: "acme", rootExecutionId: "e1", threadId: "thread-1" };
let opened: OpenedExecutionStream;
const passed: Record<string, unknown>[] = [];
const served: unknown[] = [];
/** While on, a served stream writes its head and a part, then fails. */
const failing = vi.hoisted(() => ({ isOn: false }));

vi.mock("@agboss/core/internal", async (original) => {
  const module = await original<typeof import("@agboss/core/internal")>();
  return {
    ...module,
    serveExecutionSse: (...args: Parameters<typeof module.serveExecutionSse>) => {
      served.push(args[5]);
      if (failing.isOn) {
        args[4].writeHead(200);
        args[4].write("part");
        return Promise.reject(new Error("the store's own words"));
      }
      return module.serveExecutionSse(...args);
    },
  };
});
const started: Inspector[] = [];

const eventOf = (event: ExecutionTimelineEvent, at: number, root = "e1") => ({
  at: new Date(Date.UTC(2026, 11, 1, 9, 0, at)).toISOString(),
  tenantId: "acme",
  rootExecutionId: root,
  executionId: root,
  workflow: "eval-desk-workflow",
  event,
});

const record = asFixture<ExecutionHistoryRecord>({
  executionId: "e1",
  threadId: "th",
  tenantId: "acme",
  workflow: { name: "wf", version: "1" },
  start: { name: "s" },
  status: ExecutionHistoryStatus.Finished,
  startedAt: "2026-12-01T09:00:00.000Z",
  feedback: [],
  anomalies: [],
});

beforeAll(async () => {
  const real = await openExecutionStream(SqliteStreamApplication, {
    processEnv: { AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db") },
  });
  await real.streams.appendBatch(
    TREE,
    [
      eventOf({ kind: "execution-started", start: "eval-desk-workflow", threadId: "thread-1" }, 0),
      eventOf({ kind: "execution-ended", status: "finished" }, 1),
    ],
    { maxEventsPerTree: 1000, isTerminal: true },
  );
  // a tree that goes on: its reader stays open until the inspector lets go of it
  await real.streams.appendBatch(
    { ...TREE, rootExecutionId: "open" },
    [eventOf({ kind: "execution-started", start: "eval-desk-workflow", threadId: "t" }, 0, "open")],
    { maxEventsPerTree: 1000 },
  );
  opened = {
    ...real,
    watchExecution: (id, options) => {
      passed.push({ ...options });
      return real.watchExecution(id, options);
    },
  };
});

afterAll(async () => {
  for (const one of started) await one.close();
  await opened.close();
  rmSync(CWD, { recursive: true, force: true });
});

const started1 = async (list?: ExecutionLister): Promise<Inspector> => {
  const one = await startInspector(opened, { port: 0, ...(list === undefined ? {} : { list }) });
  started.push(one);
  return one;
};

/** One request with a `Host` of the test's own choosing (`fetch` may not set it). */
const withHost = (
  inspector: Inspector,
  host: string | undefined,
  path: string,
  extra: Record<string, string> = {},
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const call = request(
      {
        host: "127.0.0.1",
        port: inspector.port,
        path,
        headers: { ...(host === undefined ? {} : { host }), ...extra },
        setHost: false,
      },
      (response) => {
        let body = "";
        response.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        response.on("end", () => {
          resolve({ status: response.statusCode ?? 0, body });
        });
      },
    );
    call.on("error", reject);
    call.end();
  });

const get = (inspector: Inspector, path: string, init?: RequestInit): Promise<Response> =>
  fetch(`http://127.0.0.1:${String(inspector.port)}${path}`, init);

describe("who may ask (#1613)", () => {
  it("a request with no token is 401 in plain text, and the words say what is needed", async () => {
    const inspector = await started1();

    const refused = await get(inspector, "/");

    expect(refused.status).toBe(401);
    expect(refused.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await refused.text()).toBe("the inspector needs the token it printed");
  });

  it("the token is read from the bearer header, else from the query; a wrong one, a short one, a long one are 401", async () => {
    const inspector = await started1();
    const { token } = inspector;
    const wrong = `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;

    const ok = async (path: string, headers: Record<string, string> = {}) =>
      (await get(inspector, path, { headers })).status;

    expect(await ok("/", { authorization: `Bearer ${token}` })).toBe(200);
    expect(await ok(`/?token=${token}`)).toBe(200);
    expect(await ok(`/?token=${token}`, { authorization: "Basic abc" })).toBe(200);
    expect(await ok(`/?token=${token}`, { authorization: `bearer ${token}` })).toBe(200);
    expect(await ok(`/?token=${token}`, { authorization: `Bearer ${wrong}` })).toBe(401);
    expect(await ok("/", { authorization: `Bearer ${wrong}` })).toBe(401);
    expect(await ok(`/?token=${wrong}`)).toBe(401);
    expect(await ok("/", { authorization: "Bearer short" })).toBe(401);
    expect(await ok("/", { authorization: `Bearer ${token}${token}` })).toBe(401);
    expect(await ok("/", { authorization: "Bearer " })).toBe(401);
    expect(await ok("/", { authorization: token })).toBe(401);
  });

  it("only the inspector's own Host is answered: 127.0.0.1 or localhost, with its port — 403 before the token is looked at", async () => {
    const inspector = await started1();
    const path = `/?token=${inspector.token}`;
    const own = String(inspector.port);

    expect((await withHost(inspector, `127.0.0.1:${own}`, path)).status).toBe(200);
    expect((await withHost(inspector, `localhost:${own}`, path)).status).toBe(200);
    for (const host of [
      `evil.example:${own}`,
      "127.0.0.1:1",
      "localhost:1",
      "127.0.0.1",
      "localhost",
      "",
    ]) {
      const refused = await withHost(inspector, host, path);
      expect(refused, host).toStrictEqual({
        status: 403,
        body: "the inspector answers only on 127.0.0.1 and its own port",
      });
    }
    expect((await withHost(inspector, "evil.example:1", "/")).status).toBe(403);
  });

  it("it only reads: GET and HEAD, anything else is 405 in plain words", async () => {
    const inspector = await started1();
    const headers = { authorization: `Bearer ${inspector.token}` };

    expect((await get(inspector, "/", { headers, method: "HEAD" })).status).toBe(200);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const refused = await get(inspector, "/", { headers, method });
      expect(refused.status, method).toBe(405);
      expect(await refused.text()).toBe("the inspector only reads: GET");
    }
  });

  it("it is on 127.0.0.1 alone, never on every interface", async () => {
    const inspector = await started1();

    const reached = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "::1", port: inspector.port });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => {
        resolve(false);
      });
    });

    expect(reached).toBe(false);
  });
});

describe("a request that cannot be read (#1613)", () => {
  const unreadable = { status: 400, body: "the inspector cannot read the request's URL" };
  const own = (inspector: Inspector) => `127.0.0.1:${String(inspector.port)}`;

  it("a target that is no URL is 400, after the Host is looked at, and the server goes on", async () => {
    const inspector = await started1();
    const headers = { authorization: `Bearer ${inspector.token}` };

    expect(await withHost(inspector, own(inspector), "//[", headers)).toStrictEqual(unreadable);
    expect(await withHost(inspector, own(inspector), "//")).toStrictEqual(unreadable);
    expect((await withHost(inspector, "evil.example:1", "//[")).status).toBe(403);
    expect((await get(inspector, "/", { headers })).status).toBe(200);
  });

  it("an execution id that cannot be decoded is 400 for the token's holder, and nothing is served", async () => {
    const inspector = await started1();
    const headers = { authorization: `Bearer ${inspector.token}` };
    served.length = 0;

    for (const id of ["%", "%zz", "%E0%A4%A"]) {
      const path = `/api/executions/${id}/stream`;
      expect(await withHost(inspector, own(inspector), path, headers), id).toStrictEqual(
        unreadable,
      );
      expect((await withHost(inspector, own(inspector), path)).status, id).toBe(401);
    }
    expect(served).toStrictEqual([]);
    expect((await get(inspector, "/", { headers })).status).toBe(200);
  });
});

describe("the token (#1613)", () => {
  it("is the same only when the text is, byte for byte; no token is never the token", () => {
    expect(sameToken("abc", "abc")).toBe(true);
    expect(sameToken("abd", "abc")).toBe(false);
    expect(sameToken("ab", "abc")).toBe(false);
    expect(sameToken("abcd", "abc")).toBe(false);
    expect(sameToken("", "abc")).toBe(false);
    expect(sameToken(null, "abc")).toBe(false);
    expect(sameToken(undefined, "abc")).toBe(false);
  });

  it("is read from a bearer header first, else from the query, else it is none", () => {
    const at = (header: string | undefined, query: string) =>
      tokenOf(
        asFixture<IncomingMessage>({
          headers: header === undefined ? {} : { authorization: header },
        }),
        new URL(`http://x/${query}`),
      );

    expect(at("Bearer one", "?token=two")).toBe("one");
    expect(at("Bearer ", "?token=two")).toBe("");
    expect(at("Basic one", "?token=two")).toBe("two");
    expect(at("bearer one", "?token=two")).toBe("two");
    expect(at("Bearerone", "?token=two")).toBe("two");
    expect(at(undefined, "?token=two")).toBe("two");
    expect(at(undefined, "")).toBeNull();
  });
});

describe("what it serves (#1613)", () => {
  it("the page has its type and its policy: nothing loads but itself", async () => {
    const inspector = await started1();

    const page = await get(inspector, `/?token=${inspector.token}`);

    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("content-security-policy")).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
    );
  });

  it("a path it does not know is 404 and says which", async () => {
    const inspector = await started1();
    const headers = { authorization: `Bearer ${inspector.token}` };

    for (const path of [
      "/nope",
      "/api/executions/e1/stream/more",
      "/x/api/executions/e1/stream",
      "/api/executions/e1/streams",
      "/api/executions//stream",
      "/api/executions/e1",
    ]) {
      const refused = await get(inspector, path, { headers });
      expect(refused.status, path).toBe(404);
      expect(refused.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await refused.text()).toBe(`nothing at ${path}`);
    }
  });

  it("an execution's stream is the operator's view, of the tenant the query names, for the id as it was encoded", async () => {
    const inspector = await started1();
    passed.length = 0;
    served.length = 0;
    const headers = { authorization: `Bearer ${inspector.token}` };

    const named = await get(inspector, "/api/executions/e%31/stream?tenantId=acme", { headers });
    const unnamed = await get(inspector, "/api/executions/e1/stream", { headers });

    expect(await named.text()).toContain("event: execution-ended");
    expect(unnamed.status).not.toBe(200);
    await unnamed.text();
    expect(passed[0]).toMatchObject({ tenantId: "acme", view: "operator" });
    expect(served).toStrictEqual([{ view: "operator", tenantId: "acme" }, { view: "operator" }]);
    expect(passed.some((options) => !("tenantId" in options))).toBe(true);
  });

  it("#1609: a stream that fails for a reason nobody named is a 500 with no cause; the inspector goes on", async () => {
    const broken = await startInspector(
      {
        ...opened,
        watchExecution: () => {
          throw new Error("the store's own words");
        },
      },
      { port: 0 },
    );
    started.push(broken);
    const headers = { authorization: `Bearer ${broken.token}` };

    const failed = await get(broken, "/api/executions/e1/stream", { headers });

    expect(failed.status).toBe(500);
    expect(await failed.text()).toBe("the request could not be answered");
    expect((await get(broken, "/", { headers })).status).toBe(200);
  });

  it("#1609: a stream that fails once it began is closed", async () => {
    const inspector = await started1();
    failing.isOn = true;
    try {
      const cut = await get(inspector, "/api/executions/e1/stream", {
        headers: { authorization: `Bearer ${inspector.token}` },
      });
      await expect(cut.text()).rejects.toThrow();
    } finally {
      failing.isOn = false;
    }
  });

  it("#1609: an id or an address that cannot be read is a 400, not the end of the process", async () => {
    const inspector = await started1();
    const headers = { authorization: `Bearer ${inspector.token}` };

    expect((await get(inspector, "/api/executions/%zz/stream", { headers })).status).toBe(400);
    const own = `127.0.0.1:${String(inspector.port)}`;
    expect((await withHost(inspector, own, "//")).status).toBe(400);
    expect((await get(inspector, "/", { headers })).status).toBe(200);
  });

  it("it says where it is, with the token in the URL", async () => {
    const inspector = await started1();

    expect(inspector.url).toBe(
      `http://127.0.0.1:${String(inspector.port)}/?token=${inspector.token}`,
    );
    expect(inspector.token).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("the picker's list (#1613)", () => {
  const authorized = (inspector: Inspector) => ({ authorization: `Bearer ${inspector.token}` });

  it("asks for the page the query names — nothing it does not name — and answers compact items as JSON", async () => {
    const asked: unknown[] = [];
    const inspector = await started1((query) => {
      asked.push(query);
      return Promise.resolve({ items: [record] });
    });

    const none = await get(inspector, "/api/executions", { headers: authorized(inspector) });
    const some = await get(
      inspector,
      `/api/executions?tenantId=acme&status=${ExecutionHistoryStatus.Failed}`,
      { headers: authorized(inspector) },
    );

    expect(none.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(
      ((await none.json()) as { items: { executionId: string }[] }).items[0]?.executionId,
    ).toBe("e1");
    expect(some.status).toBe(200);
    await some.text();
    expect(asked).toStrictEqual([
      { limit: 100 },
      { tenantId: "acme", status: ExecutionHistoryStatus.Failed, limit: 100 },
    ]);
  });

  it("a status that is none of the history's is 400 and nothing is asked", async () => {
    const asked: unknown[] = [];
    const inspector = await started1((query) => {
      asked.push(query);
      return Promise.resolve({ items: [] });
    });

    const refused = await get(inspector, "/api/executions?status=nonsense", {
      headers: authorized(inspector),
    });

    expect(refused.status).toBe(400);
    expect(refused.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await refused.text()).toBe('{"error":"status is one of the history statuses"}');
    expect(asked).toEqual([]);
  });

  it("a list that fails is 500 with no cause in it", async () => {
    const inspector = await started1(() => Promise.reject(new Error("secret store address")));

    const failed = await get(inspector, "/api/executions", { headers: authorized(inspector) });

    expect(failed.status).toBe(500);
    expect(failed.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await failed.text()).toBe('{"error":"the executions could not be listed"}');
  });

  it("with no list given there are no kept executions: an empty page", async () => {
    const inspector = await started1();

    const empty = await get(inspector, "/api/executions", { headers: authorized(inspector) });

    expect(empty.status).toBe(200);
    expect(await empty.text()).toBe('{"items":[]}');
  });
});

describe("starting and stopping (#1613)", () => {
  it("a port that is taken is refused, not waited for", async () => {
    const first = await started1();

    await expect(startInspector(opened, { port: first.port })).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
  });

  it("closing lets go of a reader that is still following, at once", async () => {
    const inspector = await startInspector(opened, { port: 0 });
    const following = await get(inspector, "/api/executions/open/stream?tenantId=acme", {
      headers: { authorization: `Bearer ${inspector.token}` },
    });
    const reading = following.text().catch(() => "closed");
    await vi.waitFor(() => {
      expect(passed.length).toBeGreaterThan(0);
    });

    const closing = inspector.close();

    await expect(
      Promise.race([
        closing.then(() => "closed"),
        new Promise((r) => {
          setTimeout(() => {
            r("hung");
          }, 5000);
        }),
      ]),
    ).resolves.toBe("closed");
    await reading;
  });
});
