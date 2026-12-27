/**
 * Unit tests for surviving mutants in `src/operator/remote-control.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { RemoteCall, RemoteClient } from "../../src/operator/remote-client.js";
import { remoteControlOf } from "../../src/operator/remote-control.js";

const TARGET = { base: "https://agents.example/control/v1", token: "tok", flags: [] as const };

function makeClient(lines: readonly string[] = []) {
  const calls: RemoteCall[] = [];
  const client = asFixture<RemoteClient>({
    target: TARGET,
    call: vi.fn((call: RemoteCall) => {
      calls.push(call);
      return Promise.resolve({ ok: true });
    }),
    lines: async function* (call: RemoteCall) {
      calls.push(call);
      for (const line of lines) yield line;
    },
  });
  return { calls, control: remoteControlOf(client) };
}

describe("remoteControlOf holds & erase check commands", () => {
  it("sets the exact holds list check command on liftHold", async () => {
    const { calls, control } = makeClient();
    await control.liftHold({ executionId: "e1", allTenants: true });
    expect(calls[0]?.check).toEqual({
      command: "holds list",
      options: [
        ["execution", "e1"],
        ["thread", undefined],
        ["reason", undefined],
        ["build", undefined],
        ["all-tenants", true],
      ],
    });
  });

  it("sets exact dry-run check commands and refusal sets for owner, thread, tenant, and actor erasures", async () => {
    const { calls, control } = makeClient();
    await control.eraseData({ tenantId: "t1", ownerId: "o1" });
    await control.eraseData({ tenantId: "t1", threadId: "th1" });
    await control.eraseData({ tenantId: "t1" });
    await control.eraseData({ tenantId: "t1", actorId: "secret-actor" });

    expect(calls[0]?.check).toEqual({
      command: "erase owner",
      options: [
        ["owner", "o1"],
        ["tenant", "t1"],
        ["dry-run", true],
      ],
    });
    expect(calls[1]?.check).toEqual({
      command: "erase thread",
      options: [
        ["thread", "th1"],
        ["tenant", "t1"],
        ["dry-run", true],
      ],
    });
    expect(calls[2]?.check).toEqual({
      command: "erase tenant",
      options: [
        ["tenant", "t1"],
        ["dry-run", true],
      ],
    });
    expect(calls[3]?.check).toEqual({
      command: "erase actor",
      options: [
        ["actor", "<actor-id>"],
        ["tenant", "t1"],
        ["dry-run", true],
      ],
    });
    expect([...(calls[0]?.ownCodes ?? [])]).toEqual([
      "erasure.abandon-not-kept",
      "erasure.blocked-by-open-pauses",
      "erasure.no-anonymisation-key",
      "erasure.trees-failed",
    ]);
    expect([...(calls[0]?.openCodes ?? [])]).toEqual(["erasure.trees-failed"]);
  });

  it("streams provenance entries, handles report, and distinguishes named errors from broken streams", async () => {
    const seen: unknown[] = [];
    const ok = makeClient([
      JSON.stringify({ kind: "provenance", entryKind: "thread", tenantId: "t1", id: "th1" }),
      JSON.stringify({ kind: "report", report: { jobId: "j1", status: "completed" } }),
    ]);
    const report = await ok.control.eraseData(
      { tenantId: "t1" },
      { provenanceManifest: (entry) => void seen.push(entry) },
    );
    expect(seen).toEqual([{ kind: "thread", tenantId: "t1", id: "th1" }]);
    expect(report).toEqual({ jobId: "j1", status: "completed" });

    const badKind = makeClient([
      JSON.stringify({
        kind: "other",
        code: "erasure.trees-failed",
        mayHaveRun: true,
        jobId: "j1",
      }),
    ]);
    await expect(
      badKind.control.eraseData({ tenantId: "t1" }, { provenanceManifest: () => undefined }),
    ).rejects.toMatchObject({ code: "remote.outcome-unknown" });

    const notJson = makeClient(["not json"]);
    await expect(
      notJson.control.eraseData({ tenantId: "t1" }, { provenanceManifest: () => undefined }),
    ).rejects.toMatchObject({ code: "remote.outcome-unknown" });

    const badCodeType = makeClient([
      JSON.stringify({ kind: "error", code: 123, mayHaveRun: false, jobId: "j1" }),
    ]);
    await expect(
      badCodeType.control.eraseData({ tenantId: "t1" }, { provenanceManifest: () => undefined }),
    ).rejects.toMatchObject({ code: "remote.outcome-unknown" });

    const noJob = makeClient([
      JSON.stringify({ kind: "error", code: "erasure.trees-failed", mayHaveRun: true }),
    ]);
    await expect(
      noJob.control.eraseData({ tenantId: "t1" }, { provenanceManifest: () => undefined }),
    ).rejects.toMatchObject({ code: "remote.outcome-unknown" });

    const dryRunStream = makeClient([]);
    await expect(
      dryRunStream.control.eraseData(
        { tenantId: "t1" },
        { dryRun: true, provenanceManifest: () => undefined },
      ),
    ).rejects.toMatchObject({ code: "remote.stream-broken" });

    const closedRefusal = makeClient([
      JSON.stringify({
        kind: "error",
        code: "erasure.no-anonymisation-key",
        mayHaveRun: false,
        jobId: "j1",
      }),
    ]);
    await expect(
      closedRefusal.control.eraseData({ tenantId: "t1" }, { provenanceManifest: () => undefined }),
    ).rejects.toMatchObject({ code: "erasure.no-anonymisation-key", jobId: "j1" });

    const openRefusal = makeClient([
      JSON.stringify({
        kind: "error",
        code: "erasure.trees-failed",
        mayHaveRun: true,
        jobId: "j2",
      }),
    ]);
    await expect(
      openRefusal.control.eraseData({ tenantId: "t1" }, { provenanceManifest: () => undefined }),
    ).rejects.toMatchObject({ code: "erasure.trees-failed", jobId: "j2" });
  });

  it("handles erasureStatus non-refusal rethrow, cancelErasure, steer, and snapshots", async () => {
    const { calls, control } = makeClient();
    const boom = new Error("network");
    const failing = remoteControlOf(
      asFixture<RemoteClient>({
        target: TARGET,
        call: () => Promise.reject(boom),
      }),
    );
    await expect(failing.erasureStatus("j1")).rejects.toBe(boom);
    await control.cancelErasure("j/1");
    await control.steer("th/1", { instruction: "go", actor: { id: "a1" } });
    await control.exportLiveSnapshots();
    await control.activateBuild(asFixture({ buildId: "b1" }));
    await expect(control.close()).resolves.toBeUndefined();

    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/erase/j%2F1/cancel",
      check: { command: "erase status", id: "j/1" },
      ownCodes: new Set(["erasure.cannot-cancel"]),
    });
    expect(calls[1]).toMatchObject({
      method: "POST",
      path: "/threads/th%2F1/steer",
      check: { command: "threads history", id: "th/1" },
      expectedActor: { id: "a1" },
    });
    expect(calls[2]).toEqual({ method: "GET", path: "/snapshots" });
    expect(calls[3]).toEqual({
      method: "POST",
      path: "/snapshots/activate",
      check: { command: "snapshots export" },
      body: { buildId: "b1" },
    });
  });
});
