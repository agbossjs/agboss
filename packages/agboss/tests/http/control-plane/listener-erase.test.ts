/**
 * #1626 (AC3, AC4): the erasure routes and the audit — an erase is the `eraser`'s, the tenant of its selection is the caller's,
 * a job of another tenant is unknown, and neither the log nor an answer names the actor an erasure forgets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { secret } from "../../../src/environments/secret.js";
import {
  fakeApp,
  get,
  post,
  serve,
  TOKENS,
  type FakeApp,
  type Served,
} from "./listener-fixture.js";

let fake: FakeApp;
let served: Served;
beforeEach(async () => {
  fake = fakeApp();
  served = await serve(fake);
});
afterEach(async () => {
  await served.stop();
});

const only = (method: string) => fake.calls.filter((call) => call.method === method);
const audits = () => fake.lines.filter((line) => line.code === "control.audit");

describe("#1626: POST /erase", () => {
  it("erases a selection of the caller's tenant with the options it names", async () => {
    fake.outcomes.set("eraseData", { jobId: "j1", status: "dry-run" });
    const answer = await post(served, "/control/v1/erase", TOKENS.eraser, {
      selection: { tenantId: "acme", ownerId: "u-42" },
      dryRun: true,
      abandonUndo: true,
      undoDrainTimeoutMs: 5000,
      anonymiseOrgId: true,
      reassignOpenPausesTo: "boss",
    });
    expect(answer.body).toEqual({ ok: true, data: { jobId: "j1", status: "dry-run" } });
    expect(only("eraseData")[0]?.args).toEqual([
      { tenantId: "acme", ownerId: "u-42" },
      {
        dryRun: true,
        abandonUndo: true,
        anonymiseOrgId: true,
        reassignOpenPausesTo: "boss",
        undoDrainTimeout: 5000,
      },
    ]);
    await post(served, "/control/v1/erase", TOKENS.eraser, { selection: {} });
    expect(only("eraseData")[1]?.args).toEqual([{ tenantId: "default" }, {}]);
  });

  it("refuses a selection of a tenant the caller does not reach, one that is no object, one with a field it does not take", async () => {
    const asAcme = (selection: unknown) =>
      post(served, "/control/v1/erase", TOKENS.admin, { selection });
    expect((await post(served, "/control/v1/erase", TOKENS.admin, {})).status).toBe(400);
    for (const bad of [null, [], "x", { ownerId: 1 }, { extra: "x" }, { tenantId: ["a"] }])
      expect((await asAcme(bad)).status).toBe(400);
    expect(fake.calls).toEqual([]);
    expect(
      (await post(served, "/control/v1/erase", TOKENS.acme, { selection: { tenantId: "other" } }))
        .status,
    ).toBe(403);
    expect(
      (
        await post(served, "/control/v1/erase", TOKENS.acme, {
          selection: { tenantId: "acme" },
          actor: "x",
        })
      ).status,
    ).toBe(403);
    expect(
      (await post(served, "/control/v1/erase", TOKENS.admin, { selection: {}, bogus: 1 })).status,
    ).toBe(400);
    expect(
      (
        await post(served, "/control/v1/erase", TOKENS.admin, {
          selection: {},
          undoDrainTimeoutMs: -1,
        })
      ).status,
    ).toBe(400);
    expect(
      (await post(served, "/control/v1/erase", TOKENS.admin, { selection: {}, dryRun: "yes" }))
        .status,
    ).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it("streams the provenance of an erasure as JSON lines before its report", async () => {
    const report = { jobId: "j1", status: "completed" };
    Object.assign(fake.app, {
      eraseData: async (_selection: unknown, options: unknown) => {
        const sink = (options as { provenanceManifest: (entry: unknown) => Promise<void> })
          .provenanceManifest;
        await sink({ kind: "execution", tenantId: "acme", id: "e1" });
        await sink({ kind: "thread", tenantId: "acme", id: "t1" });
        return report;
      },
    });
    const answer = await post(served, "/control/v1/erase", TOKENS.eraser, {
      selection: { tenantId: "acme" },
      streamProvenance: true,
    });
    expect(answer.headers.get("content-type")).toBe("application/x-ndjson");
    expect(
      (answer.body.data as string)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { kind: "provenance", entryKind: "execution", tenantId: "acme", id: "e1" },
      { kind: "provenance", entryKind: "thread", tenantId: "acme", id: "t1" },
      { kind: "report", report },
    ]);
  });
});

describe("#1626: the erasure jobs", () => {
  it("reads and cancels a job of the caller's tenant", async () => {
    fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "acme" } });
    fake.outcomes.set("cancelErasure", { jobId: "j1", status: "cancelled" });
    expect((await get(served, "/control/v1/erase/j1", TOKENS.acmeEraser)).body.data).toMatchObject({
      jobId: "j1",
    });
    expect((await get(served, "/control/v1/erase/j1", TOKENS.acme)).status).toBe(403);
    const cancelled = await post(served, "/control/v1/erase/j1/cancel", TOKENS.acmeEraser);
    expect(cancelled.body.data).toEqual({ jobId: "j1", status: "cancelled" });
    expect(only("cancelErasure")[0]?.args).toEqual(["j1"]);
  });

  it("knows no job that is absent or of another tenant, and cancels nothing of it", async () => {
    fake.outcomes.set("erasureStatus", undefined);
    expect(await get(served, "/control/v1/erase/nope", TOKENS.acmeEraser)).toMatchObject({
      status: 404,
      body: { error: { code: "erase.unknown-job" } },
    });
    fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "other" } });
    for (const answer of [
      await get(served, "/control/v1/erase/j1", TOKENS.acmeEraser),
      await post(served, "/control/v1/erase/j1/cancel", TOKENS.acmeEraser),
    ])
      expect(answer).toMatchObject({ status: 404, body: { error: { code: "erase.unknown-job" } } });
    expect(only("cancelErasure")).toEqual([]);
    expect((await get(served, "/control/v1/erase/j1", TOKENS.admin)).status).toBe(200);
  });

  it("a body on a cancel that names a field is refused", async () => {
    fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "acme" } });
    expect(
      (await post(served, "/control/v1/erase/j1/cancel", TOKENS.acmeEraser, { dryRun: true }))
        .status,
    ).toBe(400);
  });
});

describe("#1626: the audit log", () => {
  it("leaves one entry per change, whatever came of it, with the principal and the request's id", async () => {
    const ok = await post(served, "/control/v1/threads/t1/cancel", TOKENS.admin, {
      tenantId: "acme",
      reason: "secret reason",
    });
    fake.outcomes.set("pause", new Error("db password"));
    const failed = await post(served, "/control/v1/threads/t1/pause", TOKENS.operator, {});
    const refused = await post(served, "/control/v1/threads/t1/cancel", TOKENS.viewer, {});
    const denied = await post(served, "/control/v1/threads/t1/cancel", TOKENS.acme, {
      tenantId: "other",
    });
    expect(audits().map((line) => [line.message, line.tenantId, line.attributes])).toEqual([
      [
        "control plane: threads.cancel",
        "acme",
        {
          action: "threads.cancel",
          status: 200,
          requestId: ok.headers.get("x-request-id"),
          actorId: "sre-alice",
        },
      ],
      [
        "control plane: threads.pause",
        "default",
        {
          action: "threads.pause",
          status: 500,
          requestId: failed.headers.get("x-request-id"),
          actorId: "sre-olga",
        },
      ],
      [
        "control plane: threads.cancel",
        undefined,
        {
          action: "threads.cancel",
          status: 403,
          requestId: refused.headers.get("x-request-id"),
          actorId: "viewer-vera",
        },
      ],
      [
        "control plane: threads.cancel",
        undefined,
        {
          action: "threads.cancel",
          status: 403,
          requestId: denied.headers.get("x-request-id"),
          actorId: "acme-ann",
        },
      ],
    ]);
    expect(new Set(audits().map((line) => line.attributes?.requestId)).size).toBe(4);
    expect(JSON.stringify(fake.lines)).not.toMatch(/secret reason|password/u);
  });

  it("leaves no entry for a read, and an erasure's entry never names the actor", async () => {
    await get(served, "/control/v1/health", TOKENS.admin);
    expect(audits()).toEqual([]);
    await post(served, "/control/v1/erase", TOKENS.eraser, {
      selection: { tenantId: "acme", actorId: "dpo-secret-id" },
    });
    fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "acme" } });
    await post(served, "/control/v1/erase/j1/cancel", TOKENS.eraser);
    expect(
      audits().map((line) => [line.attributes?.action, line.attributes?.status, line.tenantId]),
    ).toEqual([
      ["erase.start", 200, "acme"],
      ["erase.cancel", 200, "acme"],
    ]);
    for (const line of audits()) expect(line.attributes).not.toHaveProperty("actorId");
    expect(JSON.stringify(fake.lines)).not.toMatch(/dpo-secret-id|dpo-eli/u);
  });
});

describe("#1626: the audit of what was cut off, and the erasure operator's pseudonym", () => {
  it("audits a change the client dropped before it was answered, as aborted with no status", async () => {
    let reach: () => void = () => undefined;
    const reached = {
      promise: new Promise<void>((resolve) => (reach = resolve)),
      resolve: () => reach(),
    };
    Object.assign(fake.app, {
      cancel: () => {
        reached.resolve();
        return new Promise<never>(() => undefined);
      },
    });
    const abort = new AbortController();
    const pending = fetch(`${served.origin}/control/v1/threads/t1/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKENS.admin}`, "content-type": "application/json" },
      body: "{}",
      signal: abort.signal,
    }).catch(() => undefined);
    await reached.promise;
    abort.abort();
    await vi.waitFor(() => expect(audits()).toHaveLength(1));
    await pending;
    expect(audits()[0]?.attributes).toMatchObject({
      action: "threads.cancel",
      status: 0,
      aborted: true,
      actorId: "sre-alice",
    });
  });

  it("audits a stream that failed after its first line as failed, with the status it began with", async () => {
    let calls = 0;
    const history = {
      query: () =>
        calls++ === 0
          ? Promise.resolve({ items: [{ executionId: "e" }], nextCursor: "n" })
          : Promise.reject(new Error("x")),
    };
    const resolve = fake.app.resolve.bind(fake.app);
    Object.assign(fake.app, {
      resolve: (token: unknown) =>
        typeof token === "function" && token.name === "ExecutionHistoryRepository"
          ? history
          : resolve(token as never),
    });
    await post(served, "/control/v1/executions/export", TOKENS.admin, {});
    await vi.waitFor(() => expect(audits()).toHaveLength(1));
    expect(audits()[0]?.attributes).toMatchObject({
      action: "executions.export",
      status: 200,
      failed: true,
    });
    expect(audits()[0]?.attributes).not.toHaveProperty("aborted");
  });

  it("names the operator of an erasure by a keyed, tenant-scoped pseudonym: stable under one key, another under another, never the id", async () => {
    const other = fakeApp();
    const keyed = (value: string) => ({ auditKey: secret("AUDIT"), env: { AUDIT: value } });
    const erase = async (app: FakeApp, options: object, tenantId: string, token: string) => {
      const server = await serve(app, options);
      try {
        await post(server, "/control/v1/erase", token, { selection: { tenantId }, dryRun: true });
      } finally {
        await server.stop();
      }
    };
    await erase(fake, keyed("key-one"), "acme", TOKENS.admin);
    await erase(fake, keyed("key-one"), "acme", TOKENS.admin);
    await erase(fake, keyed("key-one"), "beta", TOKENS.admin);
    await erase(fake, keyed("key-two"), "acme", TOKENS.admin);
    await erase(fake, keyed("key-one"), "acme", TOKENS.eraser);
    await vi.waitFor(() => expect(audits()).toHaveLength(5));
    const [first, again, beta, otherKey, otherActor] = audits().map((line) =>
      String(line.attributes?.operator),
    );
    expect(first).toMatch(/^[0-9a-f]{16}$/u);
    expect(again).toBe(first);
    expect(new Set([first, beta, otherKey, otherActor]).size).toBe(4);
    expect(JSON.stringify(fake.lines)).not.toMatch(/sre-alice|dpo-eli/u);
    for (const line of audits()) expect(line.attributes).not.toHaveProperty("actorId");
    expect(other.lines).toEqual([]);
    // without a key, one is made for the process: entries correlate within it
    const unkeyed = fakeApp();
    await erase(unkeyed, {}, "acme", TOKENS.admin);
    await erase(unkeyed, {}, "acme", TOKENS.admin);
    await vi.waitFor(() =>
      expect(unkeyed.lines.filter((line) => line.code === "control.audit")).toHaveLength(2),
    );
    const [one, two] = unkeyed.lines
      .filter((line) => line.code === "control.audit")
      .map((line) => line.attributes?.operator);
    expect(one).toMatch(/^[0-9a-f]{16}$/u);
    expect(two).not.toBe(one);
  });
});
