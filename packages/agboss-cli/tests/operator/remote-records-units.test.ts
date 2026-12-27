/**
 * Unit tests for surviving mutants in `src/operator/remote-records.ts`.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { RemoteCall, RemoteClient } from "../../src/operator/remote-client.js";

const closedFds: number[] = [];
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    closeSync: (fd: number) => {
      closedFds.push(fd);
      actual.closeSync(fd);
    },
  };
});

import { exportedTo, watchedOf } from "../../src/operator/remote-records.js";

const TARGET = { base: "https://agents.example/control/v1", token: "tok", flags: [] as const };
const dirs: string[] = [];

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-records-units-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeClient(lines: readonly string[], fail?: Error) {
  const calls: RemoteCall[] = [];
  const client = asFixture<RemoteClient>({
    target: TARGET,
    lines: async function* (call: RemoteCall) {
      calls.push(call);
      for (const line of lines) yield line;
      if (fail !== undefined) throw fail;
    },
  });
  return { calls, client };
}

describe("exportedTo", () => {
  it("writes execution record lines atomically and rejects non-record lines", async () => {
    const dir = tempDir();
    const file = join(dir, "nested", "out.ndjson");
    const rec = JSON.stringify({ kind: "agboss.execution-record", id: "e1" });
    const { calls, client } = makeClient([rec]);
    closedFds.length = 0;

    expect(await exportedTo(client, { tenantId: "t1" }, file)).toBe(1);
    expect(closedFds).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe(`${rec}\n`);
    expect(calls[0]).toEqual({
      method: "POST",
      path: "/executions/export",
      isRead: true,
      body: { tenantId: "t1" },
    });

    const bad = makeClient([JSON.stringify({ kind: "other" })]);
    await expect(exportedTo(bad.client, {}, join(dir, "bad.ndjson"))).rejects.toMatchObject({
      code: "remote.stream-broken",
    });
  });
});

describe("watchedOf", () => {
  const collect = async (gen: AsyncGenerator) => {
    const out: unknown[] = [];
    for await (const item of gen) out.push(item);
    return out;
  };

  it("ignores blank frames, parses valid multi-word kinds, and rejects malformed events or frames", async () => {
    const ev = (kind: string, extra: object = {}) =>
      JSON.stringify({ sequence: 1, at: "2026-01-01T00:00:00Z", event: { kind }, ...extra });
    const ok = makeClient([
      "",
      "event: msg",
      ": keepalive",
      "retry: 1000",
      `data: ${ev("step-started")}`,
      "",
    ]);
    expect(
      await collect(watchedOf(ok.client, "e1", { signal: new AbortController().signal })),
    ).toEqual([{ sequence: 1, at: "2026-01-01T00:00:00Z", event: { kind: "step-started" } }]);

    // Multi-line data lines are joined with "\n", never "" (so a split keyword stays invalid JSON)
    const splitToken = makeClient([
      'data: {"sequence":1,"at":"2026-01-01T00:00:00Z","event":{"kind":"a"},"x":tr',
      "data: ue}",
      "",
    ]);
    await expect(
      collect(watchedOf(splitToken.client, "e1", { signal: new AbortController().signal })),
    ).rejects.toMatchObject({ code: "remote.stream-broken" });

    const invalidCases = [
      ["bad kind prefix", ev("1step-started")],
      ["bad kind suffix", ev("step-started1")],
      ["bad kind uppercase", ev("Step")],
      ["bad kind segment", ev("step-1")],
      ["bad kind double dash", ev("step--started")],
      ["null value", "null"],
      ["non-json value", "{bad"],
      ["non-number seq", JSON.stringify({ sequence: "1", at: "x", event: { kind: "a" } })],
      ["non-string at", JSON.stringify({ sequence: 1, at: 2, event: { kind: "a" } })],
      ["null event", JSON.stringify({ sequence: 1, at: "x", event: null })],
      ["missing kind", JSON.stringify({ sequence: 1, at: "x", event: {} })],
      ["non-string kind", JSON.stringify({ sequence: 1, at: "x", event: { kind: 1 } })],
      ["error event frame", `event: error\ndata: ${ev("step-started")}\n`],
    ] as const;

    for (const [label, payload] of invalidCases) {
      const lines = payload.includes("\n") ? payload.split("\n") : [`data: ${payload}`, ""];
      const { client } = makeClient(lines);
      await expect(
        collect(watchedOf(client, "e1", { signal: new AbortController().signal })),
        label,
      ).rejects.toMatchObject({ code: "remote.stream-broken" });
    }
  });

  it("handles event: error with known refusal vs unknown code vs non-string code vs non-JSON", async () => {
    const known = makeClient(["event: error", 'data: {"code":"execution.erased"}', ""]);
    await expect(
      collect(watchedOf(known.client, "e1", { signal: new AbortController().signal })),
    ).rejects.toMatchObject({
      code: "execution.erased",
      message: "the control plane ended the stream (execution.erased)",
    });

    for (const data of ["null", '{"code":123}', '{"code":"other.code"}', "{bad"]) {
      const { client } = makeClient(["event: error", `data: ${data}`, ""]);
      await expect(
        collect(watchedOf(client, "e1", { signal: new AbortController().signal })),
      ).rejects.toMatchObject({ code: "remote.stream-broken" });
    }
  });

  it("swallows stream errors when signal is already aborted and rethrows otherwise", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const { client: c1 } = makeClient([], new Error("cancelled"));
    expect(await collect(watchedOf(c1, "e1", { signal: aborted.signal }))).toEqual([]);

    const live = new AbortController();
    const { client: c2 } = makeClient([], new Error("dropped"));
    await expect(collect(watchedOf(c2, "e1", { signal: live.signal }))).rejects.toMatchObject({
      code: "remote.stream-broken",
    });
  });

  it("includes --after in broken command once an event was seen, and omits it before", async () => {
    const { client: before } = makeClient(["data: partial"]);
    await expect(
      collect(watchedOf(before, "e1", { signal: new AbortController().signal })),
    ).rejects.toMatchObject({
      advice: {
        nextCommand: "agboss executions watch --remote https://agents.example/control/v1 e1",
      },
    });

    const { client: after } = makeClient([
      'data: {"sequence":7,"at":"2026-01-01T00:00:00Z","event":{"kind":"a"}}',
      "",
      "data: partial",
    ]);
    await expect(
      collect(watchedOf(after, "e1", { signal: new AbortController().signal })),
    ).rejects.toMatchObject({
      advice: {
        nextCommand:
          "agboss executions watch --after 7 --remote https://agents.example/control/v1 e1",
      },
    });
  });
});
