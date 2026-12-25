/**
 * #1625 AC6 (corr. 2): `freshRunOf` returns once the tool call's process exits even if a detached daemon left
 * behind still holds stdout/stderr open past `--drain`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { freshRunOf } from "../../src/mcp-cli/fresh-run.js";
import { freshRoot, removeRoots } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

describe("#1625 AC6: mcp-cli --drain", () => {
  it("returns after drainMs when a tool call leaves a detached daemon holding its pipes", async () => {
    const root = freshRoot("mcp-drain");
    const entry = join(root, "daemon-child.mjs");
    const pidFile = join(root, "daemon.pid");
    writeFileSync(
      entry,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const outFile = process.argv[2];
process.on("message", () => {
  writeFileSync(outFile, JSON.stringify({ ok: true, result: { done: true } }) + "\\n");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit", detached: true });
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  child.unref();
  process.exit(0);
});
`,
    );
    const run = freshRunOf(
      {
        readOnly: true,
        isRemote: false,
        timeoutMs: 5_000,
        maxOutput: 100_000,
        graceMs: 200,
        drainMs: 200,
      },
      [entry],
    );
    let stdout = "";
    try {
      const code = await run(
        ["check", "--json"],
        {
          cwd: root,
          env: { PATH: process.env.PATH },
          stdout: { write: (text: string) => (stdout += text) },
          stderr: { write: () => undefined },
        },
        new AbortController().signal,
      );
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ ok: true, result: { done: true } });
      const daemonPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(daemonPid) && daemonPid > 0).toBe(true);
      // Returned while the detached daemon was still alive holding stdout/stderr open.
      expect(() => process.kill(daemonPid, 0)).not.toThrow();
    } finally {
      try {
        const daemonPid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(daemonPid) && daemonPid > 0) process.kill(daemonPid, "SIGKILL");
      } catch {
        // daemon already exited or never started
      }
    }
  }, 15_000);
});
