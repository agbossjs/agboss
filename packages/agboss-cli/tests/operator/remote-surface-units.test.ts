/**
 * Unit tests for surviving mutants in `remote-surface.ts`, `remote-experiments.ts`,
 * `remote-values.ts`, `remote-calls.ts`, and `remote-schedules.ts`.
 */
import { ExperimentMode, Timeout } from "@agboss/core";
import { hours } from "@agboss/core/units";
import { describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { foundOr404 } from "../../src/operator/remote-calls.js";
import type { RemoteCall, RemoteClient } from "../../src/operator/remote-client.js";
import { experimentCalls } from "../../src/operator/remote-experiments.js";
import { scheduleCalls } from "../../src/operator/remote-schedules.js";
import { remoteSurfaceOf } from "../../src/operator/remote-surface.js";
import { bodyOf, paramsOf } from "../../src/operator/remote-values.js";

function recorder(result: unknown = {}) {
  const calls: RemoteCall[] = [];
  const client = asFixture<RemoteClient>({
    call: (call: RemoteCall) => {
      calls.push(call);
      return Promise.resolve(result);
    },
  });
  return { calls, client };
}

describe("remote-values & remote-calls", () => {
  it("converts dates, arrays, null, undefined in paramsOf and strips undefined in bodyOf", () => {
    const at = new Date("2026-01-01T00:00:00.000Z");
    expect(paramsOf({ at, list: [1, "a"], nil: null, undef: undefined, ok: false })).toEqual({
      at: "2026-01-01T00:00:00.000Z",
      list: ["1", "a"],
      nil: undefined,
      undef: undefined,
      ok: false,
    });
    const stripped = bodyOf({ a: 1, b: undefined, c: null, d: false });
    expect(stripped).toEqual({ a: 1, c: null, d: false });
    expect("b" in stripped).toBe(false);
  });

  it("foundOr404 rethrows non-object and null errors and returns undefined on records.not-found", async () => {
    const bad = asFixture<RemoteClient>({ call: vi.fn().mockRejectedValue(null) });
    await expect(foundOr404(bad, { method: "GET", path: "/x" })).rejects.toBeNull();
    const text = asFixture<RemoteClient>({ call: vi.fn().mockRejectedValue("boom") });
    await expect(foundOr404(text, { method: "GET", path: "/x" })).rejects.toBe("boom");
    const absent = asFixture<RemoteClient>({
      call: vi.fn().mockRejectedValue({ advice: { code: "records.not-found" } }),
    });
    expect(await foundOr404(absent, { method: "GET", path: "/x" })).toBeUndefined();
  });
});

describe("remoteSurfaceOf", () => {
  it("wires pause calls including owner refusal, anyAssignee, includeRecord, and timeout clear", async () => {
    const { calls, client } = recorder();
    const surface = remoteSurfaceOf(client);
    expect(surface.mode).toBe("remote");
    await expect(surface.close()).resolves.toBeUndefined();

    expect(() =>
      surface.answerPause(
        asFixture({ pauseId: "p/1", decision: "approve", anyOrg: true }),
        asFixture({}),
      ),
    ).toThrow(
      expect.objectContaining({
        kind: "usage",
        code: "remote.option-unsupported",
      }),
    );

    expect(() =>
      surface.answerPause(
        asFixture({ pauseId: "p/1", decision: "approve" }),
        asFixture({ ownerId: "o1" }),
      ),
    ).toThrow(
      expect.objectContaining({
        code: "remote.owner-unsupported",
        message:
          "--owner is not taken remotely: the operator is the token's, and a pause is changed as the operator",
      }),
    );

    await surface.answerPause(
      asFixture({ pauseId: "p/1", decision: "approve" }),
      asFixture({ tenantId: "t1", actor: { id: "a1" }, anyAssignee: true, includeRecord: true }),
    );
    await surface.reassignPause(
      asFixture({ pauseId: "p/1", assignees: ["u2"] }),
      asFixture({ tenantId: "t1" }),
    );
    await surface.setPauseTimeout(
      asFixture({ pauseId: "p/1", timeout: Timeout.None }),
      asFixture({ tenantId: "t1" }),
    );
    await surface.setPauseTimeout(
      asFixture({ pauseId: "p/1", timeout: hours(4) }),
      asFixture({ tenantId: "t1" }),
    );

    expect(calls[0]).toEqual({
      method: "POST",
      path: "/pauses/p%2F1/answer",
      expectedActor: { id: "a1" },
      body: { tenantId: "t1", anyAssignee: true, includeRecord: true, decision: "approve" },
    });
    expect(calls[1]).toEqual({
      method: "POST",
      path: "/pauses/p%2F1/reassign",
      expectedActor: undefined,
      body: { tenantId: "t1", assignees: ["u2"] },
    });
    expect(calls[2]?.body).toEqual({ tenantId: "t1", clear: true });
    expect(calls[3]?.body).toEqual({ tenantId: "t1", timeout: hours(4) });
  });

  it("wires thread, execution, and recorded calls with exact paths, methods, and command tags", async () => {
    const { calls, client } = recorder();
    const surface = remoteSurfaceOf(client);

    await surface.cancelThread("t/1", asFixture({ actor: { id: "a1" } }));
    await surface.stopThread("t/1", asFixture({}));
    await surface.unpauseThread("t/1", asFixture({}));
    await surface.listExecutions(asFixture({ tenantId: "t1" }));
    await surface.recordFeedback(asFixture({ executionId: "e/1", kind: "rating", score: 1 }));
    await surface.getAuditLog({ rootExecutionId: "r/1", tenantId: "t1" });
    await surface.getOutboundCalls({ rootExecutionId: "r/1", tenantId: "t1" });
    await surface.getPendingOutboundCalls(asFixture({ tenantId: "t1" }));

    expect(calls[0]).toMatchObject({ path: "/threads/t%2F1/cancel", command: "cancel" });
    expect(calls[1]).toMatchObject({ path: "/threads/t%2F1/stop", command: "stop" });
    expect(calls[2]).toMatchObject({ path: "/threads/t%2F1/unpause" });
    expect("command" in (calls[2] ?? {})).toBe(false);
    expect(calls[3]).toEqual({
      method: "GET",
      path: "/executions",
      query: { tenantId: "t1", compact: false },
    });
    expect(calls[4]).toMatchObject({ path: "/executions/e%2F1/feedback" });
    expect(calls[5]).toEqual({
      method: "GET",
      path: "/executions/r%2F1/audit",
      query: { tenantId: "t1" },
    });
    expect(calls[6]).toEqual({
      method: "GET",
      path: "/executions/r%2F1/outbound",
      query: { tenantId: "t1" },
    });
    expect(calls[7]).toEqual({
      method: "GET",
      path: "/executions/pending-outbound",
      query: { tenantId: "t1" },
    });
  });
});

describe("experimentCalls & scheduleCalls", () => {
  it("passes allTenants vs tenantId on list/create and posts abort/schedule verbs", async () => {
    const { calls, client } = recorder();
    const exp = experimentCalls(client);
    await exp.list(asFixture({ limit: 10 }));
    await exp.list(asFixture({ tenantId: "acme", workflow: "w", limit: 10 }));
    await exp.create(
      asFixture({
        name: "e",
        workflow: "w",
        mode: ExperimentMode.ShadowMirror,
        control: { buildId: "b0", weightBps: 5000 },
        variants: [],
        tenantScope: "*",
      }),
    );
    await exp.create(
      asFixture({
        name: "e",
        workflow: "w",
        mode: ExperimentMode.ShadowMirror,
        control: { buildId: "b0", weightBps: 5000 },
        variants: [],
        tenantScope: "acme",
      }),
    );
    await exp.abort("exp/1");
    expect(calls[0]?.query).toEqual({
      workflow: undefined,
      status: undefined,
      limit: 10,
      allTenants: true,
    });
    expect(calls[1]?.query).toEqual({
      workflow: "w",
      status: undefined,
      limit: 10,
      tenantId: "acme",
    });
    expect(calls[2]?.check).toEqual({
      command: "experiments list",
      options: [["all-tenants", true]],
    });
    expect(calls[3]?.check).toEqual({
      command: "experiments list",
      options: [["tenant", "acme"]],
    });
    expect(calls[4]).toEqual({
      method: "POST",
      path: "/experiments/exp%2F1/abort",
      check: { command: "experiments status", options: [["id", "exp/1"]] },
      body: {},
    });

    const sched = scheduleCalls(client);
    await sched.changeSchedule(
      asFixture({ name: "s/1", action: "pause", actor: { id: "a1" }, tenantId: "acme" }),
    );
    expect(calls[5]).toEqual({
      method: "POST",
      path: "/schedules/s%2F1/pause",
      check: { command: "schedules list" },
      command: "schedules",
      expectedActor: { id: "a1" },
      body: { tenantId: "acme" },
    });
  });
});
