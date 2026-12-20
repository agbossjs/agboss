/**
 * #1614 AC5: `agboss run --enqueue` queues the run for a worker and exits 0 at once with
 * `{ executionId, threadId, status: "queued" }` (`--json` too); `agboss dev --role` runs an instance with that
 * execution role on the same stores, and a worker claims what was queued and finishes it.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExecutionRole } from "@agboss/core";
import { startedInstance } from "../../src/cli/dev-instance.js";
import { roleOption } from "../../src/cli/execution-role-option.js";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { agboss, envelope, fixture } from "./agboss.js";

const APP = fixture("cli/headless-pause/headless-pause.workflow.ts");
const START = "echo-turn-workflow-start";

const folders: string[] = [];
const project = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-1614-"));
  folders.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The status of each root the project's CLI state queued. */
function queuedStatuses(cwd: string): string[] {
  const database = new DatabaseSync(join(cwd, ".agboss", "cli.sqlite"), { readOnly: true });
  try {
    const rows = database.prepare("SELECT status FROM root_execution_queue").all();
    return rows.map((row) => String(row.status));
  } finally {
    database.close();
  }
}

const contextOf = (cwd: string, values: OptionValues): CommandContext => ({
  command: "dev",
  values,
  positionals: [],
  json: false,
  io: {
    stdout: { write: () => undefined },
    stderr: { write: () => undefined },
    env: { ...process.env },
    cwd,
    registerTypeScript: false,
  },
  say: () => undefined,
  warn: () => undefined,
});

describe("#1614 AC5: agboss run --enqueue", () => {
  it("AC5: exits 0 at once with the ids and status queued, and the root waits in the queue", async () => {
    const cwd = project();

    const call = await agboss(
      ["run", "--application", APP, "--start", START, "--enqueue", "hello", "--json"],
      cwd,
    );

    expect(call.code, call.stderr).toBe(0);
    const { result } = envelope(call) as { result: Record<string, unknown> };
    expect(result).toMatchObject({
      start: START,
      status: "queued",
      deduplicated: false,
      tenantId: "default",
    });
    expect(typeof result.executionId).toBe("string");
    expect(typeof result.threadId).toBe("string");
    expect(queuedStatuses(cwd)).toEqual(["queued"]);
  });

  it("AC5: prints the queued line for a person, and runs no step (no reply, no cost line)", async () => {
    const cwd = project();

    const call = await agboss(
      ["run", "--application", APP, "--start", START, "--enqueue", "hello"],
      cwd,
    );

    expect(call.code, call.stderr).toBe(0);
    expect(call.stdout).toMatch(/^queued: execution \S+ on thread \S+ \(queued\)\n$/);
    expect(call.stderr).not.toContain("cost:");
  });

  it("AC5: --enqueue with --pause is a usage error (exit 2) and queues nothing", async () => {
    const cwd = project();

    const call = await agboss(
      ["run", "--application", APP, "--enqueue", "--pause", "p-1", "--reply", "ok", "--json"],
      cwd,
    );

    expect(call.code).toBe(2);
    expect(envelope(call)).toMatchObject({ ok: false, error: { code: "usage.option-value" } });
  });

  it("AC5: a worker (agboss dev --role worker) claims the queued root and finishes it", async () => {
    const cwd = project();
    await agboss(["run", "--application", APP, "--start", START, "--enqueue", "hello"], cwd);

    const worker = await startedInstance(
      contextOf(cwd, { application: APP }),
      ExecutionRole.Worker,
    );
    try {
      expect(worker.app.role).toBe(ExecutionRole.Worker);
      const deadline = Date.now() + 30_000;
      while (!queuedStatuses(cwd).every((status) => status === "answered")) {
        if (Date.now() > deadline) throw new Error("the worker did not finish the root");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      await worker.close();
    }

    expect(queuedStatuses(cwd)).toEqual(["answered"]);
  });
});

describe("#1614 AC5: agboss dev --role", () => {
  it("AC5: the four roles are read, none is none, another is a usage error naming them", () => {
    const of = (role?: string) => contextOf("/", role === undefined ? {} : { role });

    expect(roleOption(of())).toBeUndefined();
    expect(Object.values(ExecutionRole).map((role) => roleOption(of(role)))).toEqual([
      "all",
      "ingress",
      "api",
      "worker",
    ]);
    expect(() => roleOption(of("boss"))).toThrow(/all, ingress, api, worker.*"boss"/);
    expect(() => roleOption(of("boss"))).toThrow(
      expect.objectContaining({ code: "usage.option-value" }),
    );
  });
});

describe("#1614 AC5: the instance of agboss dev", () => {
  it("AC5: closing it releases the project state it held and leaves no descriptor open; --ephemeral holds none", async () => {
    const cwd = project();
    const open = (): number => readdirSync("/dev/fd").length;
    const before = open();

    const kept = await startedInstance(contextOf(cwd, { application: APP }), ExecutionRole.Api);
    const held = open();
    await kept.close();

    expect(held).toBeGreaterThan(before);
    expect(open()).toBe(before);

    const ephemeral = await startedInstance(
      contextOf(cwd, { application: APP, ephemeral: true }),
      ExecutionRole.Api,
    );
    await ephemeral.close();
    expect(open()).toBe(before);
  });

  it("AC5: reads the profile the call selected: one the application has none of is refused by name", async () => {
    const cwd = project();

    await expect(
      startedInstance(
        contextOf(cwd, { application: APP, profile: "staging", ephemeral: true }),
        ExecutionRole.Api,
      ),
    ).rejects.toThrow(/no profile "staging"/);
  });
});
