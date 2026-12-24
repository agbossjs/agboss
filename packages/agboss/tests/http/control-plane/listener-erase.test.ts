/**
 * #1626 (AC3, AC4): the erasure routes and the audit — an erase is the `eraser`'s, the tenant of its selection is the caller's,
 * a job of another tenant is unknown, and neither the log nor an answer names the actor an erasure forgets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErasureAbandonNotKeptError } from "../../../src/app/erase-options.js";
import {
  ErasureBlockedByPausesError,
  ErasureStep,
  ErasureTreesFailedError,
} from "../../../src/app/erase-scope.js";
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
const outcomes = () => audits().filter((line) => line.attributes?.phase === "outcome");

describe("#1626 T4: an erasure that open pauses are in the way of", () => {
  it.each([
    ["admin", TOKENS.admin, { pauseIds: ["p-1", "p-2"] }],
    ["eraser, who may not answer a pause", TOKENS.eraser, {}],
  ])("names their ids only to who may hold them: %s", async (_who, token, named) => {
    fake.outcomes.set("eraseData", new ErasureBlockedByPausesError(["p-1", "p-2"]));
    const answer = await post(served, "/control/v1/erase", token, {
      selection: { tenantId: "acme", actorId: "u-42" },
    });

    expect(answer.status).toBe(409);
    expect(answer.body.error).toEqual({
      code: "erasure.blocked-by-open-pauses",
      message: "the application refused the request",
      ...named,
    });
    await vi.waitFor(() => {
      expect(outcomes()).toHaveLength(1);
    });
    expect(JSON.stringify(audits())).not.toContain("p-1");
  });
});

describe("#1626: an erasure that stays open", () => {
  const FAILED = Array.from({ length: 120 }, (_, at) => `run-${String(at)}`);
  const treesFailed = () =>
    new ErasureTreesFailedError(
      new Map(FAILED.map((id) => [id, new Error("owner u-42 in thread th-9: disk full")])),
      { jobId: "job-1", step: ErasureStep.Mark },
    );
  const erase = (token: string, tenantId = "acme") =>
    post(served, "/control/v1/erase", token, { selection: { tenantId, ownerId: "u-42" } });
  const TREES = {
    code: "erasure.trees-failed",
    message: "the change failed after it was asked: it may have been made, in whole or in part",
    mayHaveRun: true,
  };

  it("names its request, the first 100 executions it failed at and their number to who may erase in the tenant, and nothing else of the error", async () => {
    fake.outcomes.set("eraseData", treesFailed());
    const answer = await erase(TOKENS.acmeEraser);

    expect(answer.status).toBe(500);
    expect(answer.body.error).toEqual({
      ...TREES,
      jobId: "job-1",
      executionIds: FAILED.slice(0, 100),
      total: 120,
    });
    await vi.waitFor(() => {
      expect(outcomes()).toHaveLength(1);
    });
    expect(outcomes()[0]?.attributes).toMatchObject({
      outcome: "failed",
      errorCode: "erasure.trees-failed",
      mayHaveRun: true,
    });
  });

  const streamedLast = async (error: Error): Promise<unknown> => {
    Object.assign(fake.app, {
      eraseData: async (
        _selection: unknown,
        options: { provenanceManifest: (entry: object) => unknown },
      ) => {
        await options.provenanceManifest({ kind: "execution", tenantId: "acme", id: "e1" });
        throw error;
      },
    });
    const response = await fetch(`${served.origin}/control/v1/erase`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKENS.acmeEraser}`, "content-type": "application/json" },
      body: JSON.stringify({
        selection: { tenantId: "acme", ownerId: "u-42" },
        streamProvenance: true,
      }),
    });
    const lines = (await response.text()).trimEnd().split("\n");
    expect([response.status, lines.length]).toEqual([200, 2]);
    return JSON.parse(lines[1] ?? "");
  };

  it.each([
    [
      "that failed at some executions",
      treesFailed,
      {
        code: "erasure.trees-failed",
        mayHaveRun: true,
        jobId: "job-1",
        executionIds: FAILED.slice(0, 100),
        total: 120,
      },
    ],
    [
      "that could not take an abandoned undo, which changed nothing",
      () => new ErasureAbandonNotKeptError("job-1"),
      { code: "erasure.abandon-not-kept", jobId: "job-1" },
    ],
    [
      "that failed at something else",
      () => new Error("owner u-42: disk full"),
      { code: "control.stream-failed", mayHaveRun: true },
    ],
  ])("a stream of its manifest ends with the request %s", async (_what, failure, last) => {
    expect(await streamedLast(failure())).toEqual({ kind: "error", ...last });
  });

  it("names the request that could not take an abandoned undo: nothing was changed", async () => {
    fake.outcomes.set("eraseData", new ErasureAbandonNotKeptError("job-1"));
    const answer = await erase(TOKENS.acmeEraser);

    expect(answer.status).toBe(409);
    expect(answer.body.error).toEqual({
      code: "erasure.abandon-not-kept",
      message: "the application refused the request",
      jobId: "job-1",
    });
  });

  it.each([
    ["a caller without the capability", TOKENS.acme, "acme", "control.capability-forbidden"],
    ["an eraser of another tenant", TOKENS.acmeEraser, "beta", "control.tenant-forbidden"],
  ])(
    "%s gets the same refusal as when there is no such request",
    async (_who, token, tenantId, code) => {
      const none = await erase(token, tenantId);
      for (const failure of [treesFailed(), new ErasureAbandonNotKeptError("job-1")]) {
        fake.outcomes.set("eraseData", failure);
        const answer = await erase(token, tenantId);
        expect(answer.status).toBe(403);
        expect(answer.body).toEqual(none.body);
        expect(answer.body.error).toMatchObject({ code });
      }
      expect(only("eraseData")).toEqual([]);
    },
  );
});

describe("#1626: POST /erase", () => {
  it("erases a selection of the caller's tenant with the options it names", async () => {
    fake.outcomes.set("eraseData", { jobId: "j1", status: "dry-run" });
    const answer = await post(served, "/control/v1/erase", TOKENS.eraser, {
      selection: { tenantId: "acme", actorId: "u-42" },
      dryRun: true,
      abandonUndo: true,
      undoDrainTimeoutMs: 5000,
      anonymiseOrgId: true,
      reassignOpenPausesTo: "boss",
    });
    expect(answer.body).toEqual({ ok: true, data: { jobId: "j1", status: "dry-run" } });
    expect(only("eraseData")[0]?.args).toEqual([
      { tenantId: "acme", actorId: "u-42" },
      {
        dryRun: true,
        abandonUndo: true,
        anonymiseOrgId: true,
        reassignOpenPausesTo: "boss",
        undoDrainTimeout: 5000,
      },
    ]);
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
      (
        await post(served, "/control/v1/erase", TOKENS.admin, {
          selection: { tenantId: "acme", ownerId: "u" },
          bogus: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post(served, "/control/v1/erase", TOKENS.admin, {
          selection: { tenantId: "acme", ownerId: "u" },
          undoDrainTimeoutMs: -1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post(served, "/control/v1/erase", TOKENS.admin, {
          selection: { tenantId: "acme", ownerId: "u" },
          dryRun: "yes",
        })
      ).status,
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
      wholeTenant: true,
      streamProvenance: true,
    });
    expect(answer.headers.get("content-type")).toBe("application/x-ndjson");
    expect(
      (answer.body.data as string)
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line)),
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
  it("leaves no entry for a read, and an erasure's entry never names the actor", async () => {
    await get(served, "/control/v1/health", TOKENS.admin);
    expect(audits()).toEqual([]);
    await post(served, "/control/v1/erase", TOKENS.eraser, {
      selection: { tenantId: "acme", actorId: "dpo-secret-id" },
    });
    fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "acme" } });
    await post(served, "/control/v1/erase/j1/cancel", TOKENS.eraser);
    await vi.waitFor(() => {
      expect(outcomes()).toHaveLength(2);
    });
    expect(
      outcomes().map((line) => [line.attributes?.action, line.attributes?.status, line.tenantId]),
    ).toEqual([
      ["erase.start", 200, "acme"],
      ["erase.cancel", 200, "acme"],
    ]);
    for (const line of audits()) expect(line.attributes).not.toHaveProperty("actorId");
    expect(JSON.stringify(fake.lines)).not.toMatch(/dpo-secret-id|dpo-eli/u);
  });
});

describe("#1626: the audit of what was cut off, and the erasure operator's pseudonym", () => {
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
    await post(served, "/control/v1/executions/export", TOKENS.admin, {
      tenantId: "acme",
    });
    await vi.waitFor(() => {
      expect(outcomes()).toHaveLength(1);
    });
    expect(outcomes()[0]?.attributes).toMatchObject({
      action: "executions.export",
      status: 200,
      outcome: "failed",
      errorCode: "control.stream-failed",
    });
    expect(outcomes()[0]?.attributes).not.toHaveProperty("aborted");
  });

  it("names the operator of an erasure by a keyed, tenant-scoped pseudonym: stable under one key, another under another, never the id", async () => {
    const keyed = (value: string) => ({
      auditKey: secret("AUDIT"),
      env: { AUDIT: `${value}-0123456789-0123456789-0123456789` },
    });
    const erase = async (app: FakeApp, options: object, tenantId: string, token: string) => {
      const server = await serve(app, options);
      try {
        await post(server, "/control/v1/erase", token, {
          selection: { tenantId },
          wholeTenant: true,
          dryRun: true,
        });
      } finally {
        await server.stop();
      }
    };
    await erase(fake, keyed("key-one"), "acme", TOKENS.admin);
    await erase(fake, keyed("key-one"), "acme", TOKENS.admin);
    await erase(fake, keyed("key-one"), "beta", TOKENS.admin);
    await erase(fake, keyed("key-two"), "acme", TOKENS.admin);
    await erase(fake, keyed("key-one"), "acme", TOKENS.eraser);
    await vi.waitFor(() => {
      expect(outcomes()).toHaveLength(5);
    });
    const [first, again, beta, otherKey, otherActor] = outcomes().map(
      (line): unknown => line.attributes?.operator,
    );
    expect(first).toMatch(/^[0-9a-f]{16}$/u);
    expect(again).toBe(first);
    expect(new Set([first, beta, otherKey, otherActor]).size).toBe(4);
    expect(JSON.stringify(fake.lines)).not.toMatch(/sre-alice|dpo-eli/u);
    for (const line of audits()) expect(line.attributes).not.toHaveProperty("actorId");
    // without a key, one is made for the process: entries correlate within it
    const unkeyed = fakeApp();
    await erase(unkeyed, {}, "acme", TOKENS.admin);
    await erase(unkeyed, {}, "acme", TOKENS.admin);
    const ended = () => unkeyed.lines.filter((line) => line.attributes?.phase === "outcome");
    await vi.waitFor(() => {
      expect(ended()).toHaveLength(2);
    });
    const [one, two] = ended().map((line) => line.attributes?.operator);
    expect(one).toMatch(/^[0-9a-f]{16}$/u);
    expect(two).not.toBe(one);
  });
});
