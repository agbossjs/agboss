/**
 * #1617 AC1: `createAppHttpHandler` — the probes of the application's health (`/readyz` is `503` when busy, unless
 * `readyWhenBusy`), the mounts (webhooks in both shapes, routes, the control plane), a path nobody takes, a listener that
 * fails, and the paths refused at construction. Served through `fetch`, the way a serverless runtime calls it.
 */
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Server as NetServer, type Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { HealthStatus } from "../../src/health/health-check.js";
import { Connections } from "../../src/http/app-http-connections.js";
import { adapterOf, createAppHttpHandler } from "../../src/http/app-http-handler.js";
import { routeTableOf } from "../../src/http/app-http-routes.js";
import { answered, serveRequest } from "../../src/http/app-http-serve.js";
import { serveRawWebhook } from "../../src/http/app-http-webhook.js";
import type {
  AppHttpOptions,
  HttpWebhookListener,
  RawBodyWebhookRequest,
} from "../../src/http/app-http-types.js";
import { kilobytes } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { fakeApp, reportOf } from "./fixtures/fake-app.js";

const URL_OF = "http://adapter.test";
const get = (path: string, init?: RequestInit): Request => new Request(`${URL_OF}${path}`, init);

function adapter(options: AppHttpOptions = {}) {
  const fake = fakeApp();
  return { fake, handler: createAppHttpHandler(fake.app, options) };
}

describe("#1617 AC1: the probes", () => {
  it("/livez and /health/live answer 200 with the report while the instance lives", async () => {
    const { handler } = adapter();

    for (const path of ["/livez", "/health/live"]) {
      const answer = await handler.fetch(get(path));
      expect(answer.status).toBe(200);
      expect(answer.headers.get("content-type")).toBe("application/json");
      expect(await answer.json()).toMatchObject({ status: "healthy", isAlive: true });
    }
  });

  it("the probes answer the aggregate only: no component, no reason, no name of a build or a store", async () => {
    const { fake, handler } = adapter();
    const detailed = {
      ...reportOf(HealthStatus.Degraded),
      components: [
        {
          name: "PostgresStore",
          kind: "store",
          status: HealthStatus.Degraded,
          reason: "connect ECONNREFUSED 10.0.0.7:5432",
        },
      ],
    };
    fake.health = { liveness: detailed as never, readiness: detailed as never };

    for (const path of ["/livez", "/health/live", "/readyz", "/health/ready"]) {
      const text = await (await handler.fetch(get(path))).text();
      expect(Object.keys(JSON.parse(text) as object).sort()).toEqual([
        "isAlive",
        "isBusy",
        "isReady",
        "status",
      ]);
      expect(text).not.toContain("PostgresStore");
      expect(text).not.toContain("ECONNREFUSED");
    }
  });

  it("a probe that answers 503 tells the log and onError why, with the components and reasons the caller is not told", async () => {
    const told: { error: unknown; url: string | undefined }[] = [];
    const { fake, handler } = adapter({
      onError: (error, req) => told.push({ error, url: req.url }),
    });
    const down = {
      ...reportOf(HealthStatus.Unhealthy),
      components: [
        {
          name: "PostgresStore",
          kind: "store",
          status: HealthStatus.Unhealthy,
          reason: "connect ECONNREFUSED",
        },
        { name: "Cache", kind: "store", status: HealthStatus.Healthy },
      ],
    };
    fake.health = { liveness: down as never, readiness: down as never };

    const answer = await handler.fetch(get("/readyz"));

    expect(answer.status).toBe(503);
    expect(await answer.text()).not.toContain("ECONNREFUSED");
    expect(fake.logged).toHaveLength(1);
    expect(fake.logged[0]).toMatchObject({ level: "warn", code: "http.probe-not-ready" });
    expect(fake.logged[0]?.message).toContain("PostgresStore (store, unhealthy)");
    expect(fake.logged[0]?.message).not.toContain("ECONNREFUSED");
    expect(fake.logged[0]?.message).not.toContain("Cache");
    expect(told).toHaveLength(1);
    expect((told[0]?.error as Error).message).toContain(
      "PostgresStore (unhealthy): connect ECONNREFUSED",
    );
    expect(told[0]?.error).toHaveProperty("report.components");
    expect(told[0]?.url).toBe("/readyz");
    await handler.fetch(get("/livez"));
    expect(fake.logged).toHaveLength(2);
  });

  it("a reason that carries credentials or a newline never reaches the log", async () => {
    const { fake, handler } = adapter({ onError: () => undefined });
    const down = {
      ...reportOf(HealthStatus.Unhealthy),
      components: [
        {
          name: "PostgresStore",
          kind: "store",
          status: HealthStatus.Unhealthy,
          reason: "connect failed https://user:secret@db.internal/app\nforged log line",
        },
      ],
    };
    fake.health = { liveness: down as never, readiness: down as never };

    await handler.fetch(get("/readyz"));

    const logged = JSON.stringify(fake.logged);
    expect(logged).not.toContain("secret");
    expect(logged).not.toContain("forged");
    expect(logged).toContain("PostgresStore");
  });

  it("a probe that answers 200 says nothing to the log", async () => {
    const { fake, handler } = adapter();

    await handler.fetch(get("/livez"));
    await handler.fetch(get("/readyz"));

    expect(fake.logged).toEqual([]);
  });

  it("the full report is served only on the path the host names, and is not a probe's", async () => {
    const detailed = {
      ...reportOf(HealthStatus.Healthy),
      components: [{ name: "PostgresStore", kind: "store", status: HealthStatus.Healthy }],
    };
    const { fake, handler } = adapter({ detailedHealthPath: "/internal/health" });
    fake.health = { liveness: detailed as never, readiness: detailed as never };
    const plain = adapter();

    const answer = await handler.fetch(get("/internal/health"));
    const post = await handler.fetch(get("/internal/health", { method: "POST", body: "x" }));

    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ components: [{ name: "PostgresStore" }] });
    expect(post.status).toBe(405);
    expect((await plain.handler.fetch(get("/internal/health"))).status).toBe(404);
  });

  it("the detailed path is 503 while the instance is not ready, and may not take another mount's path", async () => {
    const { fake, handler } = adapter({ detailedHealthPath: "/internal/health" });
    fake.health = { ...fake.health, readiness: reportOf(HealthStatus.Unhealthy) };

    expect((await handler.fetch(get("/internal/health"))).status).toBe(503);
    expect(() => adapter({ detailedHealthPath: "/livez" })).toThrow(ConfigError.Option);
  });

  it("/livez is 503 once the instance is unhealthy (stopping)", async () => {
    const { fake, handler } = adapter();
    fake.health = { ...fake.health, liveness: reportOf(HealthStatus.Unhealthy) };

    expect((await handler.fetch(get("/livez"))).status).toBe(503);
  });

  it("/readyz and /health/ready answer 200 when ready, 503 when not ready, and a degraded instance is ready", async () => {
    const { fake, handler } = adapter();

    for (const path of ["/readyz", "/health/ready"])
      expect((await handler.fetch(get(path))).status).toBe(200);
    fake.health = { ...fake.health, readiness: reportOf(HealthStatus.Degraded) };
    expect((await handler.fetch(get("/readyz"))).status).toBe(200);
    fake.health = { ...fake.health, readiness: reportOf(HealthStatus.Unhealthy) };
    const down = await handler.fetch(get("/readyz"));
    expect(down.status).toBe(503);
    expect(await down.json()).toMatchObject({ isReady: false });
  });

  it("/readyz is 503 while the instance is busy, with isBusy in the body, unless readyWhenBusy", async () => {
    const busy = {
      liveness: reportOf(HealthStatus.Healthy),
      readiness: reportOf(HealthStatus.Healthy, { isBusy: true }),
    };
    const strict = adapter();
    strict.fake.health = busy;
    const lenient = adapter({ readyWhenBusy: true });
    lenient.fake.health = busy;
    const lenientDown = adapter({ readyWhenBusy: true });
    lenientDown.fake.health = {
      ...busy,
      readiness: reportOf(HealthStatus.Unhealthy, { isBusy: true }),
    };

    const refused = await strict.handler.fetch(get("/readyz"));
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ isBusy: true, isReady: false });
    expect((await lenient.handler.fetch(get("/readyz"))).status).toBe(200);
    expect((await lenientDown.handler.fetch(get("/readyz"))).status).toBe(503);
  });

  it("the paths of the probes are the options' own, and the default ones then answer 404", async () => {
    const { handler } = adapter({ livenessPaths: ["/alive"], readinessPaths: ["/ready", "/r2"] });

    expect((await handler.fetch(get("/alive"))).status).toBe(200);
    expect((await handler.fetch(get("/r2"))).status).toBe(200);
    expect((await handler.fetch(get("/livez"))).status).toBe(404);
    expect((await handler.fetch(get("/readyz"))).status).toBe(404);
  });

  it("a probe takes GET and HEAD, no other method (405 with Allow)", async () => {
    const { handler } = adapter();

    const head = await handler.fetch(get("/livez", { method: "HEAD" }));
    const post = await handler.fetch(get("/livez", { method: "POST", body: "x" }));

    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  it("a query string does not change what a path is", async () => {
    const { handler } = adapter();

    expect((await handler.fetch(get("/livez?verbose=1"))).status).toBe(200);
  });

  it("a path no mount takes is 404 with no body", async () => {
    const { handler } = adapter();

    const answer = await handler.fetch(get("/nothing"));

    expect(answer.status).toBe(404);
    expect(await answer.text()).toBe("");
    for (const path of ["/control/v1/health", "/control/v1/executions"]) {
      const control = await handler.fetch(get(path));
      expect(control.status).toBe(404);
      expect(await control.text()).toBe("");
    }
  });
});

describe("#1617 AC1: webhooks, routes and the control plane", () => {
  const echo =
    (label: string) =>
    (req: IncomingMessage, res: ServerResponse): void => {
      res.writeHead(202, { "content-type": "text/plain", "x-label": label });
      res.end(`${label} ${req.method ?? ""} ${req.url ?? ""}`);
    };

  it("a node webhook is served at its exact path, its request as the caller sent it", async () => {
    const { handler } = adapter({
      webhooks: [{ path: "/hooks/github", listener: { kind: "node-http", handle: echo("gh") } }],
    });

    const answer = await handler.fetch(get("/hooks/github?x=1", { method: "POST", body: "{}" }));

    expect(answer.status).toBe(202);
    expect(answer.headers.get("x-label")).toBe("gh");
    expect(await answer.text()).toBe("gh POST /hooks/github?x=1");
    expect((await handler.fetch(get("/hooks/github/more"))).status).toBe(404);
  });

  it("a raw-body webhook gets the request with its body as text and its answer is written as it says", async () => {
    const seen: unknown[] = [];
    const { handler } = adapter({
      webhooks: [
        {
          path: "/hooks/slack",
          listener: {
            kind: "raw-body",
            handle: (request: RawBodyWebhookRequest) => {
              seen.push(request);
              return Promise.resolve({
                status: 201,
                body: "ok",
                contentType: "text/plain",
                headers: { "x-slack": "1" },
              });
            },
          },
        },
      ],
    });

    const answer = await handler.fetch(
      get("/hooks/slack?a=b", { method: "POST", body: "payload=é", headers: { "x-sig": "s" } }),
    );

    expect(seen).toEqual([
      {
        method: "POST",
        url: "/hooks/slack?a=b",
        headers: expect.objectContaining({ "x-sig": "s" }) as unknown,
        body: "payload=é",
        rawBody: Buffer.from("payload=é"),
      },
    ]);
    expect(answer.status).toBe(201);
    expect(answer.headers.get("content-type")).toBe("text/plain");
    expect(answer.headers.get("x-slack")).toBe("1");
    expect(await answer.text()).toBe("ok");
  });

  it("a body over maxBodyBytes is 413 with the handler not called, one of that size is handled", async () => {
    let calls = 0;
    const handle = (): Promise<{ status: number }> => {
      calls += 1;
      return Promise.resolve({ status: 204 });
    };
    const { handler } = adapter({
      webhooks: [
        { path: "/h", listener: { kind: "raw-body", handle, maxBodyBytes: kilobytes(1) } },
      ],
    });

    const over = await handler.fetch(get("/h", { method: "POST", body: "x".repeat(1025) }));
    const exact = await handler.fetch(get("/h", { method: "POST", body: "x".repeat(1024) }));

    expect([over.status, exact.status, calls]).toEqual([413, 204, 1]);
  });

  it("a raw-body webhook's body is bounded by one megabyte when it names no bound", async () => {
    let calls = 0;
    const { handler } = adapter({
      webhooks: [
        {
          path: "/h",
          listener: {
            kind: "raw-body",
            handle: () => {
              calls += 1;
              return Promise.resolve({ status: 200 });
            },
          },
        },
      ],
    });

    const over = await handler.fetch(get("/h", { method: "POST", body: "x".repeat(1_048_577) }));
    const within = await handler.fetch(get("/h", { method: "POST", body: "x".repeat(1_048_576) }));

    expect([over.status, within.status, calls]).toEqual([413, 200, 1]);
  });

  it("a raw-body listener is given the very bytes beside the text: a body that is not UTF-8 keeps its signature", async () => {
    const seen: { body: string; rawBody: Uint8Array }[] = [];
    const { handler } = adapter({
      webhooks: [
        {
          path: "/h",
          listener: {
            kind: "raw-body",
            handle: ({ body, rawBody }) => {
              seen.push({ body, rawBody });
              return Promise.resolve({ status: 200 });
            },
          },
        },
      ],
    });
    const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 0x7b, 0xff, 0xfe, 0x7d);

    await handler.fetch(new Request("http://adapter.test/h", { method: "POST", body: bytes }));
    await handler.fetch(new Request("http://adapter.test/h", { method: "POST" }));

    expect([...(seen[0]?.rawBody ?? [])]).toEqual([...bytes]);
    expect(seen[0]?.body).toBe(Buffer.from(bytes).toString("utf8"));
    expect(seen[1]).toEqual({ body: "", rawBody: Buffer.alloc(0) });
  });

  it("a raw-body listener that rejects is a 502 with no text of the error on the wire, told to onError", async () => {
    const told: unknown[] = [];
    const { fake, handler } = adapter({
      onError: (error) => told.push(error),
      webhooks: [
        {
          path: "/h",
          listener: {
            kind: "raw-body",
            handle: () => Promise.reject(new Error("secret-token-in-message")),
          },
        },
      ],
    });

    const answer = await handler.fetch(get("/h", { method: "POST", body: "x" }));

    expect(answer.status).toBe(502);
    expect(await answer.text()).toBe("");
    expect(told).toHaveLength(1);
    expect(fake.logged.map((entry) => entry.message).join()).not.toContain("secret-token");
  });

  it("a route serves every path under its prefix, the control plane its base (default /control/v1) and a given one", async () => {
    const { handler } = adapter({
      routes: [{ pathPrefix: "/admin", handler: echo("admin") }],
      controlPlane: { listener: { handler: echo("control") } },
    });
    const given = adapter({ controlPlane: { base: "/ops", listener: { handler: echo("ops") } } });

    expect(await (await handler.fetch(get("/admin"))).text()).toBe("admin GET /admin");
    expect(await (await handler.fetch(get("/admin/x/y"))).text()).toBe("admin GET /admin/x/y");
    expect(await (await handler.fetch(get("/control/v1/executions"))).text()).toBe(
      "control GET /control/v1/executions",
    );
    expect((await handler.fetch(get("/administrator"))).status).toBe(404);
    expect(await (await given.handler.fetch(get("/ops/x"))).text()).toBe("ops GET /ops/x");
    expect((await given.handler.fetch(get("/control/v1"))).status).toBe(404);
  });

  it("a listener that throws is a 500 with no text, told to onError with its request, and logged by its class", async () => {
    const told: { error: unknown; url: string | undefined }[] = [];
    const { fake, handler } = adapter({
      onError: (error, req) => told.push({ error, url: req.url }),
      routes: [
        {
          pathPrefix: "/boom",
          handler: () => {
            throw new TypeError("secret-token-in-message");
          },
        },
      ],
    });

    const answer = await handler.fetch(get("/boom/x"));

    expect(answer.status).toBe(500);
    expect(await answer.text()).toBe("");
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ url: "/boom/x" });
    expect(told[0]?.error).toBeInstanceOf(TypeError);
    expect(fake.logged).toHaveLength(1);
    expect(fake.logged[0]).toMatchObject({
      code: "http.listener-failed",
      message: "the HTTP adapter failed to serve a request: TypeError",
    });
  });

  it("an onError that throws changes nothing of the answer", async () => {
    const { handler } = adapter({
      onError: () => {
        throw new Error("the host's own");
      },
      routes: [
        {
          pathPrefix: "/boom",
          handler: () => {
            throw new Error("x");
          },
        },
      ],
    });

    expect((await handler.fetch(get("/boom"))).status).toBe(500);
  });
});

describe("#1617 AC1: the kind of a webhook listener is said, never guessed from its parameters", () => {
  const post = () => get("/h", { method: "POST", body: "signed" });
  const answerOf = async (listener: HttpWebhookListener) =>
    adapter({ webhooks: [{ path: "/h", listener }] }).handler.fetch(post());

  it("a raw-body handler gets the read body however it declares its parameters", async () => {
    const bodies: string[] = [];
    const taken = (request: RawBodyWebhookRequest) => {
      bodies.push(request.body);
      return Promise.resolve({ status: 200 });
    };
    const handles = [
      taken,
      (...args: [RawBodyWebhookRequest]) => taken(...args),
      (request: RawBodyWebhookRequest, _more = "a default", _last?: string) => taken(request),
      taken.bind(undefined),
      (request: RawBodyWebhookRequest, _second?: unknown, _third?: unknown) => taken(request),
    ];

    for (const handle of handles)
      expect((await answerOf({ kind: "raw-body", handle })).status).toBe(200);

    expect(bodies).toEqual(handles.map(() => "signed"));
  });

  it("a node handler gets the request with its body unread, however it declares its parameters", async () => {
    const node = (req: IncomingMessage, res: ServerResponse): void => {
      req.setEncoding("utf8");
      req.on("data", (part: string) => res.write(part));
      req.on("end", () => res.end());
    };
    const handles: ((req: IncomingMessage, res: ServerResponse) => void)[] = [
      node,
      (...args: [IncomingMessage, ServerResponse]) => {
        node(...args);
      },
      node.bind(undefined),
    ];

    for (const handle of handles)
      expect(await (await answerOf({ kind: "node-http", handle })).text()).toBe("signed");
  });

  it("a listener that is an object with state keeps it: handle and settled are called on it", async () => {
    class Channel {
      readonly kind = "raw-body";
      readonly seen: string[] = [];
      handle(request: RawBodyWebhookRequest): Promise<{ status: number }> {
        this.seen.push(request.body);
        return Promise.resolve({ status: 200 });
      }
      settled(): Promise<void> {
        this.seen.push("settled");
        return Promise.resolve();
      }
    }
    const listener = new Channel();
    const { handler } = adapter({ webhooks: [{ path: "/h", listener }] });

    expect((await handler.fetch(post())).status).toBe(200);
    await handler.drain();

    expect(listener.seen).toEqual(["signed", "settled"]);
  });

  const nothing = (): void => undefined;
  const unsaid: [string, object | undefined][] = [
    ["no kind", { handle: nothing }],
    ["another kind", { kind: "webhook", handle: nothing }],
    ["a bare function", nothing],
    ["nothing", undefined],
  ];
  it.each(unsaid)(
    "%s is refused when the adapter is made, naming the two kinds",
    (_name, listener) => {
      const webhooks = [{ path: "/h", listener: asFixture<HttpWebhookListener>(listener) }];

      expect(() => adapter({ webhooks })).toThrow(ConfigError.Option);
      expect(() => adapter({ webhooks })).toThrow(
        /webhooks\[0\]\.listener.*"raw-body".*"node-http"/u,
      );
    },
  );

  it("a kind with no handle is refused, naming it", () => {
    const listener = asFixture<HttpWebhookListener>({ kind: "raw-body", handler: () => undefined });

    expect(() => adapter({ webhooks: [{ path: "/h", listener }] })).toThrow(
      /webhooks\[0\]\.listener has no handle/u,
    );
  });

  it("a settled that is no function is refused, naming it", () => {
    const listener = asFixture<HttpWebhookListener>({
      kind: "raw-body",
      handle: () => ({ status: 200 }),
      settled: Promise.resolve(),
    });

    expect(() => adapter({ webhooks: [{ path: "/h", listener }] })).toThrow(
      /webhooks\[0\]\.listener\.settled is no function/u,
    );
  });
});

describe("#1617 AC1: mounts that take one path are refused at construction", () => {
  const route = (pathPrefix: string) => ({ pathPrefix, handler: () => undefined });

  it.each([
    [
      "a probe and a webhook",
      { webhooks: [{ path: "/livez", listener: { kind: "node-http", handle: () => undefined } }] },
    ],
    ["a route over the probes", { routes: [route("/")] }],
    ["two routes", { routes: [route("/a"), route("/a/b")] }],
    [
      "a control plane inside a route",
      { routes: [route("/control")], controlPlane: { listener: { handler: () => undefined } } },
    ],
    ["both probes on one path", { livenessPaths: ["/p"], readinessPaths: ["/p"] }],
    ["a path that is none", { routes: [route("admin")] }],
  ] satisfies [string, AppHttpOptions][])("%s", (_name, options) => {
    expect(() => adapter(options)).toThrow(ConfigError.Option);
  });

  it("an A2A or MCP endpoint is refused when the application does not list it, and one needs a publicUrl", () => {
    class NotAnEndpoint {
      readonly unused = true;
    }

    expect(() => adapter({ endpoints: [{ endpoint: NotAnEndpoint, base: "/a2a" }] })).toThrow();
  });

  it("clash errors name the exact mount labels for probes, detailedHealthPath, webhooks, routes, controlPlane", () => {
    const { fake } = adapter();
    const route = (pathPrefix: string) => ({ pathPrefix, handler: () => undefined });
    const hook = (path: string) => ({
      path,
      listener: { kind: "node-http" as const, handle: () => undefined },
    });

    expect(() =>
      routeTableOf(fake.app, { detailedHealthPath: "/d", webhooks: [hook("/d")] }),
    ).toThrow(/detailedHealthPath.*webhooks\[0\]\.path/u);
    expect(() => routeTableOf(fake.app, { livenessPaths: ["/p"], readinessPaths: ["/p"] })).toThrow(
      /livenessPaths\[0\].*readinessPaths\[0\]/u,
    );
    expect(() => routeTableOf(fake.app, { routes: [route("/a"), route("/a/b")] })).toThrow(
      /routes\[0\]\.pathPrefix.*routes\[1\]\.pathPrefix/u,
    );
    expect(() =>
      routeTableOf(fake.app, {
        routes: [route("/ops")],
        controlPlane: { base: "/ops", listener: { handler: () => undefined } },
      }),
    ).toThrow(/routes\[0\]\.pathPrefix.*controlPlane\.base/u);
    class UnlistedEndpoint {
      readonly unused = true;
    }
    expect(() =>
      routeTableOf(fake.app, {
        endpoints: [{ endpoint: UnlistedEndpoint, base: "/ep" }],
        publicUrl: "https://x.test",
      }),
    ).toThrow();
    expect(() =>
      routeTableOf(fake.app, {
        routes: [route("/r")],
        webhooks: [hook("/r")],
      }),
    ).toThrow(/webhooks\[0\]\.path.*routes\[0\]\.pathPrefix/u);

    // prefix "/" matches any path
    const rootTable = routeTableOf(fake.app, {
      livenessPaths: [],
      readinessPaths: [],
      routes: [route("/")],
    });
    expect(rootTable.find("/anything/here")?.kind).toBe("node");

    // exact target matched before prefix
    const exactTable = routeTableOf(fake.app, {
      livenessPaths: ["/live"],
      readinessPaths: [],
    });
    expect(exactTable.find("/live")?.kind).toBe("liveness");
    expect(exactTable.find("/live/more")).toBeUndefined();
  });
});

describe("#1617: serveRequest, answered, serveRawWebhook, Connections, and adapterOf unit edges", () => {
  const fakeRes = () => {
    const emitter = new EventEmitter();
    const state = {
      status: 0,
      headers: {} as Record<string, string>,
      body: "",
      writableFinished: false,
      destroyed: false,
      shouldKeepAlive: true,
    };
    const res = Object.assign(emitter, state, {
      writeHead(status: number, headers: Record<string, string> = {}) {
        res.status = status;
        res.headers = headers;
        return res;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) res.body += String(chunk);
        res.writableFinished = true;
        emitter.emit("finish");
        return res;
      },
      destroy() {
        res.destroyed = true;
        emitter.emit("close");
        return res;
      },
    });
    return res;
  };

  it("serveRequest defaults missing url to '/' and missing method to 'GET', rejects // and #, and does not call probed for detail", async () => {
    const fake = fakeApp();
    fake.health = {
      ...fake.health,
      readiness: reportOf(HealthStatus.Unhealthy),
    };
    const probed = vi.fn();
    const failed = vi.fn();
    const routes = routeTableOf(fake.app, {
      livenessPaths: [],
      readinessPaths: [],
      detailedHealthPath: "/detail",
    });
    const rootOnly = routeTableOf(fake.app, {
      livenessPaths: [],
      readinessPaths: [],
      routes: [{ pathPrefix: "/", handler: () => undefined }],
    });
    const serving = {
      app: fake.app,
      routes,
      options: {},
      isDraining: () => false,
      failed,
      probed,
    };

    // missing url -> "/"
    const rootRes = fakeRes();
    await serveRequest(
      { ...serving, routes: rootOnly },
      asFixture<IncomingMessage>({ url: undefined, method: "GET" }),
      asFixture<ServerResponse>(rootRes),
    );
    expect(rootRes.status).toBe(0);

    // bad targets -> 400
    for (const bad of ["//host/x", "/a#b", "no-slash"]) {
      const r = fakeRes();
      await serveRequest(
        serving,
        asFixture<IncomingMessage>({ url: bad, method: "GET" }),
        asFixture<ServerResponse>(r),
      );
      expect(r.status).toBe(400);
    }

    // trailing double slash is a valid literal path (404, not 400)
    const trailingSlashes = fakeRes();
    await serveRequest(
      serving,
      asFixture<IncomingMessage>({ url: "/a//", method: "GET" }),
      asFixture<ServerResponse>(trailingSlashes),
    );
    expect(trailingSlashes.status).toBe(404);

    // detail path with unhealthy report never calls probed(); missing method defaults to GET
    const detailRes = fakeRes();
    await serveRequest(
      serving,
      asFixture<IncomingMessage>({ url: "/detail", method: undefined }),
      asFixture<ServerResponse>(detailRes),
    );
    expect(detailRes.status).toBe(503);
    expect(probed).not.toHaveBeenCalled();
  });

  it("answered shares one socket close listener across requests and removes finished waiters", async () => {
    const socket = Object.assign(new EventEmitter(), { destroyed: false });
    const r1 = fakeRes();
    const r2 = fakeRes();
    const r3 = fakeRes();

    const p1 = answered(asFixture<IncomingMessage>({ socket }), asFixture<ServerResponse>(r1));
    const p2 = answered(asFixture<IncomingMessage>({ socket }), asFixture<ServerResponse>(r2));
    const p3 = answered(asFixture<IncomingMessage>({ socket }), asFixture<ServerResponse>(r3));
    const r4 = fakeRes();
    const p4 = answered(asFixture<IncomingMessage>({ socket }), asFixture<ServerResponse>(r4));
    expect(socket.listenerCount("close")).toBe(1);

    r1.writableFinished = true;
    r1.emit("finish");
    await p1;

    r4.emit("close");
    await p4;

    socket.destroyed = true;
    socket.emit("close");
    await Promise.all([p2, p3]);
    expect(r2.writableFinished).toBe(false);
    expect(r3.writableFinished).toBe(false);
  });

  it("serveRawWebhook streams body limit (off+pause+destroy), exact maxBodyBytes, gone on close/error, and default method/url", async () => {
    // streamed body exceeding limit without content-length
    const reqOver = Object.assign(new EventEmitter(), {
      headers: {},
      paused: false,
      destroyed: false,
      pause() {
        reqOver.paused = true;
      },
      destroy() {
        reqOver.destroyed = true;
      },
    });
    const resOver = fakeRes();
    const handlerOver = vi.fn(() => Promise.resolve({ status: 200 }));
    const overPromise = serveRawWebhook(
      asFixture<IncomingMessage>(reqOver),
      asFixture<ServerResponse>(resOver),
      { handler: handlerOver, maxBodyBytes: 4 },
      () => undefined,
    );
    reqOver.emit("data", Buffer.from("123"));
    reqOver.emit("data", Buffer.from("45"));
    await overPromise;
    expect(reqOver.paused).toBe(true);
    expect(reqOver.listenerCount("data")).toBe(0);
    expect(reqOver.destroyed).toBe(true);
    expect(resOver.status).toBe(413);
    expect(handlerOver).not.toHaveBeenCalled();

    // close and error before end resolve "gone"
    for (const event of ["close", "error"] as const) {
      const goneReq = Object.assign(new EventEmitter(), { headers: {} });
      const goneRes = fakeRes();
      const goneHandler = vi.fn(() => Promise.resolve({ status: 200 }));
      const p = serveRawWebhook(
        asFixture<IncomingMessage>(goneReq),
        asFixture<ServerResponse>(goneRes),
        { handler: goneHandler, maxBodyBytes: 10 },
        () => undefined,
      );
      goneReq.emit(event, new Error("drop"));
      await p;
      expect(goneHandler).not.toHaveBeenCalled();
    }

    // content-length equal to maxBodyBytes + missing method/url defaults
    const seen: unknown[] = [];
    const okReq = Object.assign(new EventEmitter(), {
      headers: { "content-length": "4" },
      method: undefined,
      url: undefined,
    });
    const okRes = fakeRes();
    const okPromise = serveRawWebhook(
      asFixture<IncomingMessage>(okReq),
      asFixture<ServerResponse>(okRes),
      {
        handler: (request) => {
          seen.push({ method: request.method, url: request.url, body: request.body });
          return Promise.resolve({ status: 200 });
        },
        maxBodyBytes: 4,
      },
      () => undefined,
    );
    okReq.emit("data", Buffer.from("abcd"));
    okReq.emit("end");
    await okPromise;
    expect(seen).toEqual([{ method: "POST", url: "/", body: "abcd" }]);
    expect(okRes.status).toBe(200);
  });

  it("Connections tracks open sockets, resting idle bytes, closeUnasked, close, and cut", async () => {
    const server = createServer();
    const netClose = vi.spyOn(NetServer.prototype, "close").mockImplementation(function (
      this: NetServer,
      cb?: (err?: Error) => void,
    ) {
      cb?.();
      return this;
    });
    const closeSpy = vi.spyOn(server, "close").mockImplementation(() => server);
    try {
      const connections = new Connections(asFixture<Server>(server));

      const makeSocket = (bytesRead: number) => {
        const s = Object.assign(new EventEmitter(), {
          bytesRead,
          destroyed: false,
          destroy() {
            s.destroyed = true;
            s.emit("close");
          },
        });
        return s;
      };

      // unknown socket ignored
      const unknownRes = fakeRes();
      server.emit(
        "request",
        asFixture<IncomingMessage>({ socket: makeSocket(0), complete: true }),
        asFixture<ServerResponse>(unknownRes),
      );
      expect(() => unknownRes.emit("finish")).not.toThrow();

      // socket closed removes it from open so cut() does not destroy it again
      const closedDestroy = vi.fn();
      const closedSock = Object.assign(new EventEmitter(), {
        bytesRead: 0,
        destroyed: false,
        destroy: closedDestroy,
      });
      server.emit("connection", asFixture<Socket>(closedSock));
      closedSock.emit("close");

      // socket with unasked request is destroyed by closeUnasked(); active kept
      const idleSock = makeSocket(10);
      const busySock = makeSocket(20);
      const incompleteSock = makeSocket(30);
      server.emit("connection", asFixture<Socket>(idleSock));
      server.emit("connection", asFixture<Socket>(busySock));
      server.emit("connection", asFixture<Socket>(incompleteSock));

      const busyRes1 = fakeRes();
      const busyRes2 = fakeRes();
      server.emit(
        "request",
        asFixture<IncomingMessage>({ socket: busySock, complete: true }),
        asFixture<ServerResponse>(busyRes1),
      );
      server.emit(
        "request",
        asFixture<IncomingMessage>({ socket: busySock, complete: true }),
        asFixture<ServerResponse>(busyRes2),
      );
      const incRes = fakeRes();
      server.emit(
        "request",
        asFixture<IncomingMessage>({ socket: incompleteSock, complete: false }),
        asFixture<ServerResponse>(incRes),
      );

      connections.closeUnasked();
      expect(idleSock.destroyed).toBe(true);
      expect(busySock.destroyed).toBe(false);
      expect(incompleteSock.destroyed).toBe(false);

      // a resting idle socket is destroyed immediately by close() (via closeIdle())
      const restingSock = makeSocket(15);
      server.emit("connection", asFixture<Socket>(restingSock));
      const restingRes = fakeRes();
      server.emit(
        "request",
        asFixture<IncomingMessage>({ socket: restingSock, complete: true }),
        asFixture<ServerResponse>(restingRes),
      );
      restingRes.emit("finish");
      expect(restingSock.destroyed).toBe(false);

      // finishing first of two responses does not mark resting; finishing incomplete does not either
      busyRes1.emit("finish");
      incRes.emit("finish");

      const closing = connections.close();
      expect(restingSock.destroyed).toBe(true);
      expect(busySock.destroyed).toBe(false);
      expect(incompleteSock.destroyed).toBe(false);

      // finishing last response when isClosing destroys idle socket immediately
      busyRes2.emit("finish");
      expect(busySock.destroyed).toBe(true);
      expect(closeSpy).toHaveBeenCalled();

      // cut destroys remaining socket, not the one already removed on close
      connections.cut();
      expect(incompleteSock.destroyed).toBe(true);
      expect(closedDestroy).not.toHaveBeenCalled();
      await closing;
    } finally {
      netClose.mockRestore();
      closeSpy.mockRestore();
    }
  });

  it("adapterOf drain-cut-short logs unanswered count and closeConnections flips shouldKeepAlive cleanly", async () => {
    const fake = fakeApp();
    const onError = vi.fn();
    let releaseSlow: () => void = () => undefined;
    const adapterInst = adapterOf(fake.app, {
      onError,
      drainTimeout: undefined,
      routes: [
        {
          pathPrefix: "/slow",
          handler: async () => {
            await new Promise<void>((resolve) => {
              releaseSlow = resolve;
            });
          },
        },
      ],
    });

    const finishedSocket = Object.assign(new EventEmitter(), { destroyed: false });
    const finishedRes = fakeRes();
    adapterInst.handler.listener(
      asFixture<IncomingMessage>({ url: "/done", method: "GET", socket: finishedSocket }),
      asFixture<ServerResponse>(finishedRes),
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    finishedRes.shouldKeepAlive = true;

    const socket = Object.assign(new EventEmitter(), { destroyed: false });
    const r1 = fakeRes();
    r1.shouldKeepAlive = false;
    const r2 = fakeRes();
    adapterInst.handler.listener(
      asFixture<IncomingMessage>({ url: "/slow", method: "GET", socket }),
      asFixture<ServerResponse>(r1),
    );
    adapterInst.handler.listener(
      asFixture<IncomingMessage>({ url: "/slow", method: "GET", socket }),
      asFixture<ServerResponse>(r2),
    );
    adapterInst.closeConnections();
    expect(finishedRes.shouldKeepAlive).toBe(true);
    expect(r1.shouldKeepAlive).toBe(false);
    expect(r2.shouldKeepAlive).toBe(false);

    const deadline = adapterInst.deadline();
    const wait = adapterInst.waitIdle(deadline);
    void fake.clock.advance("10s");
    expect(await wait).toBe(false);
    expect(fake.logged[0]?.message).toContain("2 requests were still being answered");
    releaseSlow();
  });

  it("routeTableOf reports node kind, omits settled when absent, tolerates settled cleared before drain, and adapterOf re-runs settled when a request starts and finishes mid-settled", async () => {
    const fake = fakeApp();
    const plainHook = { kind: "node-http" as const, handle: () => undefined };
    const plainTable = routeTableOf(fake.app, {
      livenessPaths: [],
      readinessPaths: [],
      webhooks: [{ path: "/nh", listener: plainHook }],
    });
    expect(plainTable.find("/nh")?.kind).toBe("node");
    expect(plainTable.settled).toEqual([]);

    const mutableHook: {
      kind: "node-http";
      handle: () => undefined;
      settled?: () => Promise<void>;
    } = {
      kind: "node-http",
      handle: () => undefined,
      settled: () => Promise.resolve(),
    };
    const mutableTable = routeTableOf(fake.app, {
      livenessPaths: [],
      readinessPaths: [],
      webhooks: [{ path: "/m", listener: mutableHook }],
    });
    mutableHook.settled = undefined;
    await expect(mutableTable.settled[0]?.()).resolves.toBeUndefined();

    // request that begins AND finishes during settled() causes idle() to run a second pass
    let passes = 0;
    const drainFake = fakeApp();
    const inst = adapterOf(drainFake.app, {
      routes: [
        {
          pathPrefix: "/quick",
          handler: (_req, res) => {
            res.writeHead(200).end("ok");
          },
          settled: async () => {
            passes += 1;
            if (passes === 1) {
              const quickSocket = Object.assign(new EventEmitter(), { destroyed: false });
              const quickRes = fakeRes();
              inst.handler.listener(
                asFixture<IncomingMessage>({ url: "/quick", method: "GET", socket: quickSocket }),
                asFixture<ServerResponse>(quickRes),
              );
              await new Promise<void>((resolve) => {
                setImmediate(resolve);
              });
            }
          },
        },
      ],
    });
    await inst.handler.drain();
    expect(passes).toBe(2);
  });
});
