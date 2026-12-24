/**
 * #1626 (review r2: F1, F2, F3): what a changing route refuses before it asks the application anything — a mode that is not
 * one, a selection that names nothing, a parameter in the query — and the tenant it never makes up.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "../../../src/core/error-families/effect-errors.js";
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

const asAdmin = (path: string, body: unknown = {}) =>
  post(served, `/control/v1${path}`, TOKENS.admin, body);
const refusalOf = async (path: string, body: unknown = {}) => {
  const { status, body: answer } = await asAdmin(path, body);
  return [status, answer.error?.code];
};
const BODY_INVALID = [400, "control.body-invalid"];
const QUERY_INVALID = [400, "control.query-invalid"];

/** Every changing route, with a body it takes. */
const CHANGES: readonly (readonly [path: string, body: object])[] = [
  ["/pauses/p1/answer", { reply: "yes" }],
  ["/pauses/p1/reassign", { assignees: ["a"] }],
  ["/pauses/p1/timeout", { clear: true }],
  ["/threads/t1/cancel", {}],
  ["/threads/t1/stop", {}],
  ["/threads/t1/pause", {}],
  ["/threads/t1/unpause", {}],
  ["/threads/t1/steer", { instruction: "go" }],
  ["/holds/lift", { executionId: "e1" }],
  ["/holds/cancel", { executionId: "e1" }],
  ["/executions/e1/feedback", { score: 1, kind: "k" }],
  ["/outbound-calls/c1/settle", { outcome: "executed", reason: "in the books" }],
  ["/executions/export", { tenantId: "acme" }],
  ["/snapshots/activate", { buildId: "b" }],
  ["/erase", { selection: { tenantId: "acme", ownerId: "u" } }],
  ["/erase/j1/cancel", {}],
];

describe("#1626 F1: the mode of a stop and a pause", () => {
  it.each(["stop", "pause"])("%s takes the two modes and refuses any other text", async (verb) => {
    for (const mode of ["after_step", "graceful", "Immediate", "", 1, null])
      expect(await refusalOf(`/threads/t1/${verb}`, { mode })).toEqual(BODY_INVALID);
    expect(fake.calls).toEqual([]);
    for (const mode of ["after-step", "immediate"])
      expect((await asAdmin(`/threads/t1/${verb}`, { mode })).status).toBe(200);
    expect(fake.calls.map((call) => call.args[1])).toMatchObject([
      { mode: "after-step" },
      { mode: "immediate" },
    ]);
  });

  it("a dry run refuses what the change itself would: a mode, an owner that is no text", async () => {
    for (const body of [{ mode: "graceful" }, { ownerId: 7 }, { anyOwner: "yes" }])
      expect(await refusalOf("/threads/t1/stop", { ...body, dryRun: true })).toEqual(BODY_INVALID);
    expect(fake.calls).toEqual([]);
  });
});

describe("#1626 F2: an erasure names what it erases", () => {
  it.each([
    [{}],
    [{ ownerId: "u" }],
    [{ tenantId: "" }],
    [{ tenantId: "acme", ownerId: "" }],
    [{ tenantId: "acme", threadId: "" }],
    [{ tenantId: "acme", ownerId: null }],
    [{ tenantId: "acme" }],
  ])("refuses the selection %j", async (selection) => {
    expect(await refusalOf("/erase", { selection })).toEqual(BODY_INVALID);
    expect(fake.calls).toEqual([]);
  });

  it("erases a whole tenant only when the request says so, and says nothing else", async () => {
    const selection = { tenantId: "acme" };
    for (const wholeTenant of [false, "yes"])
      expect(await refusalOf("/erase", { selection, wholeTenant })).toEqual(BODY_INVALID);
    expect(
      await refusalOf("/erase", { selection: { ...selection, ownerId: "u" }, wholeTenant: true }),
    ).toEqual(BODY_INVALID);
    expect(fake.calls).toEqual([]);

    expect((await asAdmin("/erase", { selection, wholeTenant: true })).status).toBe(200);
    expect(fake.calls).toEqual([{ method: "eraseData", args: [{ tenantId: "acme" }, {}] }]);
  });
});

describe("#1626 F2: a bulk change of holds names what it changes", () => {
  it.each(["/holds/lift", "/holds/cancel"])("%s", async (path) => {
    for (const body of [
      {},
      { tenantId: "acme" },
      { allTenants: true },
      { limit: 5, operatorReason: "r" },
      { dryRun: true },
      { all: false },
      { all: true, executionId: "e1" },
      { executionId: "" },
      { reason: "no-such-reason" },
    ])
      expect([body, await refusalOf(path, body)]).toEqual([body, BODY_INVALID]);
    expect(fake.calls).toEqual([]);

    expect((await asAdmin(path, { all: true, tenantId: "acme" })).status).toBe(200);
    expect(fake.calls[0]?.args).toEqual([
      { tenantId: "acme", actor: { id: "sre-alice", orgId: "ops" } },
    ]);
  });
});

describe("#1626 F2: a change never makes up its tenant", () => {
  const actor = { id: "sre-alice", orgId: "ops" };

  it.each([
    ["/pauses/p1/answer", { reply: "yes" }, "resume"],
    ["/pauses/p1/reassign", { assignees: ["a"] }, "reassignPause"],
    ["/pauses/p1/timeout", { clear: true }, "setPauseTimeout"],
    ["/threads/t1/cancel", {}, "cancel"],
    ["/threads/t1/cancel", { dryRun: true }, "getStatusHistory"],
    ["/threads/t1/stop", {}, "stop"],
    ["/threads/t1/pause", {}, "pause"],
    ["/threads/t1/unpause", {}, "unpause"],
    ["/threads/t1/steer", { instruction: "go" }, "steer"],
    ["/holds/lift", { executionId: "e1" }, "liftHold"],
    ["/holds/cancel", { executionId: "e1" }, "cancelHeld"],
    ["/executions/e1/feedback", { score: 1, kind: "k" }, "recordFeedback"],
    [
      "/outbound-calls/c1/settle",
      { outcome: "executed", reason: "in the books" },
      "settleOutboundCall",
    ],
  ])(
    "%s %j names no tenant to the application, whose own gate decides",
    async (path, body, method) => {
      fake.outcomes.set("getStatusHistory", []);
      expect((await asAdmin(path, body)).status).toBe(200);
      expect(fake.calls.map((call) => call.method)).toEqual([method]);
      for (const argument of fake.calls[0]?.args ?? [])
        expect(Object(argument)).not.toHaveProperty("tenantId");

      fake.outcomes.set(
        method,
        new ValidationError.TenantRequired({ operation: "cancel", help: "pass a tenant" }),
      );
      expect(await refusalOf(path, body)).toEqual([400, "validation.tenant-required"]);
    },
  );

  it("a caller of one tenant who names none is refused: it does not reach the one an application without tenants has", async () => {
    const answer = await post(served, "/control/v1/threads/t1/cancel", TOKENS.acme, {});
    expect([answer.status, answer.body.error?.code]).toEqual([403, "control.tenant-forbidden"]);
    expect(fake.calls).toEqual([]);
  });

  it("an export, which reads the store itself, names a tenant or every tenant", async () => {
    expect(await refusalOf("/executions/export", {})).toEqual(BODY_INVALID);
    expect(await refusalOf("/executions/export", { allTenants: false })).toEqual(BODY_INVALID);
    expect(fake.calls).toEqual([]);
    expect((await asAdmin("/executions/export", { tenantId: "acme" })).status).toBe(200);
    expect(fake.calls[0]?.args[0]).toMatchObject({ tenantId: "acme" });
    expect((await asAdmin("/executions/export", { allTenants: true })).status).toBe(200);
    expect(fake.calls[1]?.args[0]).toMatchObject({ tenantId: undefined });
    expect((await asAdmin("/threads/t1/cancel", { tenantId: "acme" })).status).toBe(200);
    expect(fake.calls[2]?.args).toEqual(["t1", { tenantId: "acme", actor }]);
  });

  it("an export's dates are ISO 8601, in UTC or with an offset: nothing is guessed", async () => {
    for (const since of ["1", "yesterday", "01/02/2026", "2026-01-01T10:00:00", "2026-13-01"])
      expect([since, await refusalOf("/executions/export", { tenantId: "acme", since })]).toEqual([
        since,
        BODY_INVALID,
      ]);
    expect(fake.calls).toEqual([]);
    for (const since of ["2026-01-01", "2026-01-01T10:00:00Z", "2026-01-01T10:00:00.5+02:00"])
      expect((await asAdmin("/executions/export", { tenantId: "acme", since })).status).toBe(200);
  });
});

describe("#1626 F3: a change takes nothing from the query, and no field it does not know", () => {
  it.each(CHANGES)("%s", async (path, body) => {
    fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "acme" } });
    for (const query of ["dryRun=true", "tenantId=acme", "allTenants=true", "x", "dryRun=false"])
      expect([query, await refusalOf(`${path}?${query}`, body)]).toEqual([query, QUERY_INVALID]);
    for (const extra of [{ dry_run: true }, { dryrun: true }, { actor: "x" }, { tenant: "acme" }])
      expect([extra, await refusalOf(path, { ...body, ...extra })]).toEqual([extra, BODY_INVALID]);
    expect(fake.calls).toEqual([]);
    expect((await asAdmin(`${path}?`, body)).status).toBe(200);
  });
});

describe("#1626 F8: the bound of a body", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5])(
    "a maxBodySize of %s is refused at the start: it would be no bound",
    async (maxBodySize) => {
      await expect(serve(fakeApp(), { maxBodySize: maxBodySize as never })).rejects.toThrow(
        "[control.max-body-size-invalid]",
      );
    },
  );
});
