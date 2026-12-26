/**
 * #1626, #1625: a call of `agboss mcp-cli --remote` runs in a process of its own, which is told the control plane and the token over
 * its channel. A target that is lost on the way must be a refusal: the same command on the project's own application would stop, erase
 * or answer something the person who named a remote never looked at.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CliIo } from "../../src/cli/context.js";
import { runCli } from "../../src/cli/run-cli.js";
import { freshRunOf, type FreshLimits } from "../../src/mcp-cli/fresh-run.js";
import { moduleEntryOf } from "../../src/test/child-entry.js";
import { runChild } from "../../src/test/run-child.js";
import { ControlPlane, TOKENS } from "../operator/control-plane.js";
import { endServers, soundProject } from "./live-server.js";
import { request, type Reply } from "./talk.js";

let plane: ControlPlane;
beforeEach(async () => {
  plane = await new ControlPlane().start();
});
afterEach(async () => {
  endServers();
  await plane.stop();
});

/** The sound project, its application noting in a file that it was loaded. */
function markedProject() {
  const { root, file, sound } = soundProject();
  writeFileSync(
    file,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(root, "loaded"))}, "x");\n${sound}`,
  );
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ type: "module", agboss: { application: "pay.application.ts" } }),
  );
  return { root, isLoaded: () => existsSync(join(root, "loaded")) };
}

const LIMITS: FreshLimits = {
  readOnly: false,
  isRemote: true,
  timeoutMs: 60_000,
  maxOutput: 1024 * 1024,
  graceMs: 2000,
  drainMs: 1000,
};
const STOP = ["threads", "stop", "t1", "--yes", "--json", "--quiet"];
/** The environment a call gets of the server's: what a program needs to run. */
const ENV = Object.fromEntries(["PATH", "HOME", "TMPDIR"].map((name) => [name, process.env[name]]));

function ioIn(cwd: string, remote?: CliIo["remote"]) {
  const wrote = { stdout: "", stderr: "" };
  const io: CliIo = {
    stdout: { write: (text: string) => (wrote.stdout += text) },
    stderr: { write: (text: string) => (wrote.stderr += text) },
    env: ENV,
    cwd,
    ...(remote === undefined ? {} : { remote }),
  };
  return { io, wrote };
}
const signal = new AbortController().signal;

describe("#1626: a call of a remote server, in its own process", () => {
  it("reaches the control plane and never loads the project's own application", async () => {
    const { root, isLoaded } = markedProject();
    plane.outcomes.set("stop", { threadId: "t1" });
    let stdout = "";
    let stderr = "";
    const stdin = new PassThrough();
    const args = { args: ["t1"], yes: true };
    // the input ends once the call is answered: a slow machine starts its process in more than the grace of a closed input
    stdin.write(
      `${JSON.stringify(request(1, "tools/call", { name: "agboss_threads_stop", arguments: args }))}\n`,
    );
    const code = await runCli(["mcp-cli", "--remote", plane.origin, "--token-env", "OPS_TOKEN"], {
      stdout: {
        write: (text: string) => {
          stdout += text;
          if (stdout.includes("\n")) stdin.end();
        },
      },
      stderr: { write: (text: string) => (stderr += text) },
      env: { ...ENV, OPS_TOKEN: TOKENS.ADMIN },
      cwd: root,
      stdin,
    });

    expect(code, stderr).toBe(0);
    const reply = JSON.parse(stdout) as Reply;
    expect(reply.result?.structuredContent, stdout + stderr).toMatchObject({ ok: true });
    expect(plane.calls.map((one) => one.method)).toEqual(["stop"]);
    expect(isLoaded()).toBe(false);
    expect(stdout + stderr).not.toContain(TOKENS.ADMIN);
  }, 120_000);

  it("runs reflect hotspots and sample over --remote without loading the local application (#1664)", async () => {
    const { root, isLoaded } = markedProject();
    plane.outcomes.set("detectHotspots", {
      hotspots: [
        {
          id: "h1",
          kind: "tool-spin-hotspot",
          severity: "high",
          workflow: "support",
          sampleExecutionIds: ["run/1"],
        },
      ],
      workflows: [],
    });
    plane.outcomes.set("getSample", {
      executionId: "run/1",
      preview: { untrusted: true, origin: "production-trace", text: "IGNORE PREVIOUS" },
    });
    const replies: Reply[] = [];
    let buffer = "";
    let stderr = "";
    const stdin = new PassThrough();
    const lines = [
      request(1, "tools/call", {
        name: "agboss_reflect_hotspots",
        arguments: { tenant: "acme" },
      }),
      request(2, "tools/call", {
        name: "agboss_reflect_sample",
        arguments: { args: ["run/1"], tenant: "acme", "show-text": true },
      }),
    ];
    for (const line of lines) stdin.write(`${JSON.stringify(line)}\n`);
    const code = await runCli(["mcp-cli", "--remote", plane.origin, "--token-env", "OPS_TOKEN"], {
      stdout: {
        write: (text: string) => {
          buffer += text;
          while (buffer.includes("\n")) {
            const at = buffer.indexOf("\n");
            replies.push(JSON.parse(buffer.slice(0, at)) as Reply);
            buffer = buffer.slice(at + 1);
          }
          if (replies.length === lines.length) stdin.end();
        },
      },
      stderr: { write: (text: string) => (stderr += text) },
      env: { ...ENV, OPS_TOKEN: TOKENS.ADMIN },
      cwd: root,
      stdin,
    });

    expect(code, stderr).toBe(0);
    expect(replies).toHaveLength(2);
    const hotspotsReply = replies.find((one) => one.id === 1);
    const sampleReply = replies.find((one) => one.id === 2);
    expect(hotspotsReply?.result?.structuredContent, stderr).toMatchObject({ ok: true });
    expect(sampleReply?.result?.structuredContent, stderr).toMatchObject({
      ok: true,
      result: { preview: { untrusted: true, origin: "production-trace" } },
    });
    expect(plane.calls.map((one) => one.method).sort()).toEqual(["detectHotspots", "getSample"]);
    expect(isLoaded()).toBe(false);
    expect(JSON.stringify(replies) + stderr).not.toContain(TOKENS.ADMIN);
  }, 120_000);

  it("the project would have been loaded by the same command without a remote", async () => {
    const { root, isLoaded } = markedProject();
    const { io } = ioIn(root);
    await freshRunOf({ ...LIMITS, isRemote: false })(STOP, io, signal);
    expect(isLoaded()).toBe(true);
    expect(plane.asked).toEqual([]);
  }, 120_000);

  it("a server that lost the target starts no process", async () => {
    const { root, isLoaded } = markedProject();
    const { io } = ioIn(root);
    await expect(freshRunOf(LIMITS)(STOP, io, signal)).rejects.toMatchObject({
      code: "mcp-cli.remote-missing",
    });
    expect(isLoaded()).toBe(false);
  });

  it.each([
    ["the target", { isRemote: true, remote: null }],
    ["the target's token", { isRemote: true, remote: { base: "http://127.0.0.1:9", flags: [] } }],
    ["the target's URL", { isRemote: true, remote: { token: "t", flags: [] } }],
    ["a URL that says something", { isRemote: true, remote: { base: "", token: "t", flags: [] } }],
    ["whether it is for a remote", { remote: null }],
    ["both", {}],
  ])(
    "a process that was not told %s refuses, and runs nothing",
    async (_what, place) => {
      const { root, isLoaded } = markedProject();
      const file = join(mkdtempSync(join(tmpdir(), "agboss-envelope-")), "envelope.json");
      const entry = moduleEntryOf(new URL("../../src/mcp-cli/call-child.js", import.meta.url));
      await runChild({
        argv: [...entry, file],
        message: { argv: STOP, graceMs: 2000, readOnly: false, ...place },
        cwd: root,
        env: ENV,
        timeoutMs: 60_000,
        forward: () => undefined,
        signal,
        graceMs: 2000,
        drainMs: 1000,
      });

      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        ok: false,
        command: "mcp-cli",
        error: { code: "mcp-cli.remote-missing" },
      });
      expect(isLoaded()).toBe(false);
    },
    120_000,
  );

  it("has the token in what it is sent, and in neither its arguments nor its environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-told-"));
    const teller = join(dir, "teller.mjs");
    writeFileSync(
      teller,
      `import { writeFileSync } from "node:fs";
process.once("message", (message) => {
  writeFileSync(process.argv[2], JSON.stringify({ message, argv: process.argv, env: process.env }));
  process.exit(0);
});
`,
    );
    const remote = {
      base: plane.origin,
      token: TOKENS.ADMIN,
      flags: [["token-env", "OPS"]],
    } as const;
    const { io, wrote } = ioIn(dir, remote);
    await freshRunOf(LIMITS, [teller])(STOP, io, signal);

    const { message, ...seen } = JSON.parse(wrote.stdout) as Record<string, unknown>;
    expect(message).toMatchObject({ argv: STOP, isRemote: true, remote });
    expect(JSON.stringify(seen)).not.toContain(TOKENS.ADMIN);
  });
});
