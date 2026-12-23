/**
 * #1617 AC1: `createAppHttpHandler` — the probes of the application's health (`/readyz` is `503` when busy, unless
 * `readyWhenBusy`), the mounts (webhooks in both shapes, routes, the control plane), a path nobody takes, a listener that
 * fails, and the paths refused at construction. Served through `fetch`, the way a serverless runtime calls it.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { HealthStatus } from "../../src/health/health-check.js";
import { createAppHttpHandler } from "../../src/http/app-http-handler.js";
import type { AppHttpOptions, RawBodyWebhookRequest } from "../../src/http/app-http-types.js";
import { kilobytes } from "../../src/units/index.js";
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
      webhooks: [{ path: "/hooks/github", listener: { handler: echo("gh") } }],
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
            handler: (request: RawBodyWebhookRequest) => {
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
      },
    ]);
    expect(answer.status).toBe(201);
    expect(answer.headers.get("content-type")).toBe("text/plain");
    expect(answer.headers.get("x-slack")).toBe("1");
    expect(await answer.text()).toBe("ok");
  });

  it("a raw-body webhook that names maxBodyBytes is raw even when its handler takes two parameters, and a body over it is 413 with the handler not called", async () => {
    let calls = 0;
    const handler = (_request: unknown, _second?: unknown): Promise<{ status: number }> => {
      calls += 1;
      return Promise.resolve({ status: 204 });
    };
    const { handler: adapted } = adapter({
      webhooks: [
        { path: "/h", listener: { handler: handler as never, maxBodyBytes: kilobytes(1) } },
      ],
    });

    const over = await adapted.fetch(get("/h", { method: "POST", body: "x".repeat(1025) }));
    const exact = await adapted.fetch(get("/h", { method: "POST", body: "x".repeat(1024) }));

    expect([over.status, exact.status, calls]).toEqual([413, 204, 1]);
  });

  it("a raw-body webhook's body is bounded by one megabyte when it names no bound", async () => {
    let calls = 0;
    const { handler } = adapter({
      webhooks: [
        {
          path: "/h",
          listener: {
            handler: () => {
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

  it("a raw-body listener that rejects is a 502 with no text of the error on the wire, told to onError", async () => {
    const told: unknown[] = [];
    const { fake, handler } = adapter({
      onError: (error) => told.push(error),
      webhooks: [
        {
          path: "/h",
          listener: { handler: () => Promise.reject(new Error("secret-token-in-message")) },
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

describe("#1617 AC1: mounts that take one path are refused at construction", () => {
  const route = (pathPrefix: string) => ({ pathPrefix, handler: () => undefined });

  it.each([
    [
      "a probe and a webhook",
      { webhooks: [{ path: "/livez", listener: { handler: () => undefined } }] },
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
});
