/**
 * #1626 (review r2: F5, F7; spec answer 2026-12-23): a change leaves two `control.audit` entries under one request id —
 * `attempted` before it runs, `outcome` after — that say who, what and where; when the first cannot be written nothing runs,
 * except a cancel, a stop and a pause of a thread, whose answer says the audit is degraded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { secret } from "../../../src/environments/secret.js";
import { pauseKeyOf } from "../../../src/infrastructure/pause-key.js";
import { fakeApp, post, serve, TOKENS, type FakeApp, type Served } from "./listener-fixture.js";

let fake: FakeApp;
let served: Served;
beforeEach(async () => {
  fake = fakeApp();
  served = await serve(fake);
});
afterEach(async () => {
  await served.stop();
});

const audits = () => fake.lines.filter((line) => line.code === "control.audit");
/** The attributes of the entries, once `count` of them are written (an outcome follows the answer). */
const entries = async (count: number): Promise<Record<string, unknown>[]> => {
  await vi.waitFor(() => {
    expect(audits()).toHaveLength(count);
  });
  return audits().map((line) => ({
    ...(line.tenantId === undefined ? {} : { tenantId: line.tenantId }),
    ...line.attributes,
  }));
};
const asAdmin = (path: string, body: unknown = {}) =>
  post(served, `/control/v1${path}`, TOKENS.admin, body);

describe("#1626 F5a: what an entry says was changed", () => {
  const SELECTION = { tenantId: "acme", ownerId: "u" };
  it.each([
    ["/threads/secret-thread-7/cancel", {}, "threads.cancel", { threadId: "secret-thread-7" }],
    [
      "/threads/t1/cancel",
      { anyOwner: true },
      "threads.cancel",
      { threadId: "t1", anyOwner: true },
    ],
    ["/threads/t1/stop", { anyOwner: true }, "threads.stop", { threadId: "t1", anyOwner: true }],
    ["/threads/t1/pause", { anyOwner: true }, "threads.pause", { threadId: "t1", anyOwner: true }],
    [
      "/threads/t1/unpause",
      { anyOwner: true },
      "threads.unpause",
      { threadId: "t1", anyOwner: true },
    ],
    ["/threads/t1/stop", {}, "threads.stop", { threadId: "t1" }],
    ["/threads/t1/pause", {}, "threads.pause", { threadId: "t1" }],
    ["/threads/t1/unpause", {}, "threads.unpause", { threadId: "t1" }],
    ["/threads/t1/steer", { instruction: "go" }, "threads.steer", { threadId: "t1" }],
    ["/threads/t1/cancel", { dryRun: true }, "threads.cancel", { threadId: "t1", dryRun: true }],
    [
      "/pauses/p-secret/answer",
      { reply: "yes" },
      "pauses.answer",
      { pauseKey: pauseKeyOf("default", "p-secret") },
    ],
    [
      "/pauses/p-secret/timeout",
      { clear: true, tenantId: "acme" },
      "pauses.timeout",
      { tenantId: "acme", pauseKey: pauseKeyOf("acme", "p-secret") },
    ],
    [
      "/pauses/p-secret/reassign",
      { assignees: ["ann", { group: "C-1" }, { group: "a\nb" }] },
      "pauses.reassign",
      {
        pauseKey: pauseKeyOf("default", "p-secret"),
        assigneeGroups: '["C-1","(not a key)"]',
        assigneeGroupCount: 2,
      },
    ],
    [
      "/holds/cancel",
      { executionId: "e1", reason: "no-compatible-build", dryRun: true },
      "holds.cancel",
      { executionId: "e1", reason: "no-compatible-build", dryRun: true },
    ],
    ["/holds/lift", { all: true, allTenants: true }, "holds.lift", { all: true, allTenants: true }],
    [
      "/executions/e1/feedback",
      { score: 1, kind: "k", comment: "secret comment" },
      "executions.feedback",
      { executionId: "e1" },
    ],
    [
      "/outbound-calls/c1/settle",
      { outcome: "executed", reason: "secret comment", result: "p-secret" },
      "outbound-calls.settle",
      { outboundCall: "c1" },
    ],
    ["/executions/export", { allTenants: true }, "executions.export", { allTenants: true }],
    ["/snapshots/activate", { buildId: "b1" }, "snapshots.activate", { buildId: "b1" }],
  ])("%s %j", async (path, body, action, target) => {
    fake.outcomes.set("getStatusHistory", []);
    const answer = await asAdmin(path, body);
    expect(answer.status).toBe(200);
    const about = {
      action,
      requestId: answer.headers.get("x-request-id"),
      actorId: "sre-alice",
      ...target,
    };
    expect(await entries(2)).toEqual([
      { phase: "attempted", ...about },
      { phase: "outcome", ...about, status: 200, outcome: "succeeded" },
    ]);
    expect(JSON.stringify(fake.lines)).not.toMatch(/p-secret|secret comment/u);
  });

  it("P2-2: refused thread mutations audit threadId and validated anyOwner, never invalid or forbidden values", async () => {
    const forbidden = await post(served, "/control/v1/threads/t1/cancel", TOKENS.acme, {
      tenantId: "other",
      anyOwner: true,
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error?.code).toBe("control.tenant-forbidden");
    expect(await entries(1)).toEqual([
      {
        phase: "outcome",
        action: "threads.cancel",
        requestId: forbidden.headers.get("x-request-id"),
        actorId: "acme-ann",
        threadId: "t1",
        anyOwner: true,
        status: 403,
        outcome: "refused",
        errorCode: "control.tenant-forbidden",
      },
    ]);

    const badMode = await post(served, "/control/v1/threads/t2/stop", TOKENS.admin, {
      mode: "bogus",
      anyOwner: true,
    });
    expect(badMode.status).toBe(400);
    expect(await entries(2)).toContainEqual({
      phase: "outcome",
      action: "threads.stop",
      requestId: badMode.headers.get("x-request-id"),
      actorId: "sre-alice",
      threadId: "t2",
      anyOwner: true,
      status: 400,
      outcome: "refused",
      errorCode: "control.body-invalid",
    });

    const badFlag = await post(served, "/control/v1/threads/t3/pause", TOKENS.admin, {
      anyOwner: "yes",
    });
    expect(badFlag.status).toBe(400);
    const pauseAudit = (await entries(3))[2];
    expect(pauseAudit).toMatchObject({ threadId: "t3", status: 400, outcome: "refused" });
    expect(pauseAudit).not.toHaveProperty("anyOwner");
  });

  it("names an erasure by its kind and a pseudonym of what it forgets, a job by its id, and neither names a person", async () => {
    await asAdmin("/erase", { selection: SELECTION, dryRun: true });
    await asAdmin("/erase", { selection: { tenantId: "acme", ownerId: "other" } });
    await asAdmin("/erase", { selection: { tenantId: "acme" }, wholeTenant: true });
    fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "acme" } });
    await asAdmin("/erase/j1/cancel");
    const said = await entries(8);
    const started = said.filter(
      (entry) => entry.phase === "attempted" && entry.action === "erase.start",
    );
    expect(started).toMatchObject([
      { tenantId: "acme", selection: "owner", dryRun: true },
      { tenantId: "acme", selection: "owner" },
      { tenantId: "acme", selection: "tenant" },
    ]);
    expect(started[0]?.subject).toMatch(/^[0-9a-f]{16}$/u);
    expect(started[1]?.subject).not.toBe(started[0]?.subject);
    expect(started[1]).not.toHaveProperty("dryRun");
    expect(started[2]).not.toHaveProperty("subject");
    expect(said.at(-1)).toMatchObject({ action: "erase.cancel", jobId: "j1", tenantId: "acme" });
    for (const entry of said) expect(entry).not.toHaveProperty("actorId");
    expect(JSON.stringify(fake.lines)).not.toMatch(/sre-alice|"u"|other/u);
  });

  it("writes no text of a path that is no key", async () => {
    await asAdmin(`/threads/${encodeURIComponent("a\nforged line")}/cancel`);
    expect((await entries(2))[0]).toMatchObject({ threadId: "(not a key)" });
  });
});

describe("#1626 F5b: attempted, then the outcome", () => {
  it("the attempt is written before the application is asked, the outcome after the answer", async () => {
    const seen: unknown[] = [];
    Object.assign(fake.app, {
      cancel: () => {
        seen.push(...audits().map((line): unknown => line.attributes?.phase));
        return Promise.resolve({ state: "cancelled" });
      },
    });
    await asAdmin("/threads/t1/cancel");
    expect(seen).toEqual(["attempted"]);
    expect((await entries(2)).map((entry) => entry.phase)).toEqual(["attempted", "outcome"]);
  });

  it("the outcome carries the status and the code of a refusal and of a failure", async () => {
    fake.outcomes.set("pause", new Error("db password"));
    await asAdmin("/threads/t1/pause");
    await post(served, "/control/v1/threads/t1/stop", TOKENS.viewer);
    await asAdmin("/threads/t1/stop", { mode: "graceful" });
    const said = await entries(4);
    expect(said).toMatchObject([
      { phase: "attempted", action: "threads.pause" },
      { phase: "outcome", status: 500, outcome: "failed", errorCode: "control.failed" },
      // refused before it was attempted: the outcome alone
      {
        phase: "outcome",
        status: 403,
        outcome: "refused",
        errorCode: "control.capability-forbidden",
      },
      { phase: "outcome", status: 400, outcome: "refused", errorCode: "control.body-invalid" },
    ]);
    expect(JSON.stringify(fake.lines)).not.toContain("password");
  });

  it("a change the client did not wait for has the outcome it had, once it had it, as aborted", async () => {
    let settle = (): void => undefined;
    const reached = new Promise<void>((resolve) => {
      Object.assign(fake.app, {
        cancel: () => {
          resolve();
          return new Promise((done) => {
            settle = () => {
              done({ state: "cancelled" });
            };
          });
        },
      });
    });
    const abort = new AbortController();
    const pending = fetch(`${served.origin}/control/v1/threads/t1/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKENS.admin}`, "content-type": "application/json" },
      body: "{}",
      signal: abort.signal,
    }).catch(() => undefined);
    await reached;
    abort.abort();
    await pending;
    await served.stop();
    expect(await entries(1)).toMatchObject([{ phase: "attempted" }]);
    settle();
    expect((await entries(2))[1]).toMatchObject({
      phase: "outcome",
      outcome: "succeeded",
      status: 0,
      aborted: true,
    });
    served = await serve(fake);
  });
});

describe("#1626: the groups of a reassignment in its entries", () => {
  it("are the first ten and their number: a request does not decide how long an entry is", async () => {
    const assignees = Array.from({ length: 30 }, (_, at) => ({ group: `C-${String(at)}` }));
    await asAdmin("/pauses/p1/reassign", { assignees });
    const [attempted] = await entries(2);
    expect(JSON.parse(String(attempted?.assigneeGroups))).toEqual(
      assignees.slice(0, 10).map(({ group }) => group),
    );
    expect(attempted?.assigneeGroupCount).toBe(30);
  });

  it("a reassignment to persons names none of them", async () => {
    await asAdmin("/pauses/p1/reassign", { assignees: ["ann"] });
    for (const entry of await entries(2)) {
      expect(entry).not.toHaveProperty("assigneeGroups");
      expect(JSON.stringify(entry)).not.toContain("ann");
    }
  });
});

describe("#1626 F5b: an audit that cannot be written", () => {
  const FAIL_CLOSED: readonly (readonly [string, object])[] = [
    ["/pauses/p1/answer", { reply: "yes" }],
    ["/pauses/p1/reassign", { assignees: ["a"] }],
    ["/pauses/p1/timeout", { clear: true }],
    ["/threads/t1/unpause", {}],
    ["/threads/t1/steer", { instruction: "go" }],
    ["/holds/lift", { all: true }],
    ["/holds/cancel", { all: true }],
    ["/executions/e1/feedback", { score: 1, kind: "k" }],
    ["/outbound-calls/c1/settle", { outcome: "executed", reason: "in the books" }],
    ["/executions/export", { allTenants: true }],
    ["/snapshots/activate", { buildId: "b" }],
    ["/erase", { selection: { tenantId: "acme", ownerId: "u" } }],
  ];

  it.each(FAIL_CLOSED)("%s is 503 and nothing runs", async (path, body) => {
    fake.refuseLogs(true);
    const answer = await asAdmin(path, body);
    expect([answer.status, answer.body.error?.code]).toEqual([503, "control.audit-unavailable"]);
    expect(fake.calls).toEqual([]);
    expect(answer.headers.has("x-agboss-audit-degraded")).toBe(false);
  });

  it("cancels no erasure either: only the job was read", async () => {
    fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "acme" } });
    fake.refuseLogs(true);
    expect((await asAdmin("/erase/j1/cancel")).status).toBe(503);
    expect(fake.calls.map((call) => call.method)).toEqual(["erasureStatus"]);
  });

  it.each(["cancel", "stop", "pause"])(
    "%s of a thread is an emergency: it runs, and its answer says the audit is degraded",
    async (verb) => {
      fake.refuseLogs(true);
      const answer = await asAdmin(`/threads/t1/${verb}`);
      expect([answer.status, answer.headers.get("x-agboss-audit-degraded")]).toEqual([200, "true"]);
      expect(fake.calls.map((call) => call.method)).toEqual([verb]);
      fake.refuseLogs(false);
      expect((await asAdmin(`/threads/t1/${verb}`)).headers.has("x-agboss-audit-degraded")).toBe(
        false,
      );
    },
  );

  it("an outcome that cannot be written undoes nothing: the change is answered as it went", async () => {
    Object.assign(fake.app, {
      unpause: () => {
        fake.refuseLogs(true);
        return Promise.resolve({ status: "finished" });
      },
    });
    const answer = await asAdmin("/threads/t1/unpause");
    expect([answer.status, answer.body.data]).toEqual([200, { status: "finished" }]);
    expect(await entries(1)).toMatchObject([{ phase: "attempted" }]);
  });

  it("a log that takes the entry and never says so holds neither the emergency nor the refusal", async () => {
    fake.stallLogs();
    const stop = asAdmin("/threads/t1/stop");
    const steer = asAdmin("/threads/t1/steer", { instruction: "go" });
    await vi.waitFor(() => {
      expect(fake.stalled()).toBe(2);
    });
    expect(fake.calls).toEqual([]);
    await fake.clock.advance(5000 as never);
    expect((await stop).headers.get("x-agboss-audit-degraded")).toBe("true");
    expect((await steer).status).toBe(503);
    expect(fake.calls.map((call) => call.method)).toEqual(["stop"]);
  });
});

describe("#1626 F7: the key of the pseudonyms", () => {
  const warned = (app: FakeApp) =>
    app.lines.filter((line) => line.code === "control.audit-key-missing").length;

  it("is warned about at the start when it is left out: two instances would name one person twice", async () => {
    expect(warned(fake)).toBe(1);
    const keyed = fakeApp();
    const server = await serve(keyed, {
      auditKey: secret("AUDIT"),
      env: { AUDIT: "0123456789-0123456789-0123456789" },
    });
    await server.stop();
    expect(warned(keyed)).toBe(0);
  });

  it("is refused when it is short enough to be guessed", async () => {
    await expect(
      serve(fakeApp(), { auditKey: secret("AUDIT"), env: { AUDIT: "x".repeat(31) } }),
    ).rejects.toThrow("[control.audit-key-weak]");
  });
});
