/** #1625 AC6 — the command `agboss mcp-cli`: what it refuses, and the server it starts with the folder and the mode it was given. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/run-cli.js";
import { versionsAt } from "../../src/cli/version.js";
import { request } from "./talk.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** `agboss mcp-cli <argv>` on `cwd` with the given lines on stdin: its exit code and what it wrote. */
async function serve(argv: string[], cwd: string, input: unknown[] | undefined) {
  let stdout = "";
  let stderr = "";
  const stdin = new PassThrough();
  const done = runCli(["mcp-cli", ...argv], {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    env: {},
    cwd,
    registerTypeScript: false,
    ...(input === undefined ? {} : { stdin }),
  });
  for (const line of input ?? []) stdin.write(`${JSON.stringify(line)}\n`);
  stdin.end();
  const code = await done;
  return { code, stdout, stderr };
}

const replies = (stdout: string): { id: number; result: Record<string, unknown> }[] =>
  stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });

describe("AC6: the command agboss mcp-cli", () => {
  it("AC6: --remote is exit 2 with its code, sentence and hint; no stdin is exit 2 with its own", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-cmd-"));
    dirs.push(root);

    const remote = await serve(["--remote", "https://x.test", "--json"], root, []);
    const none = await serve(["--json"], root, undefined);

    expect(remote.code).toBe(2);
    expect(JSON.parse(remote.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "mcp-cli.remote-unavailable",
        message:
          "--remote needs the authenticated control plane (#1626), which this build does not have",
        hint: "run mcp-cli on the project's own machine, without --remote",
      },
    });
    expect(none.code).toBe(2);
    expect(JSON.parse(none.stdout)).toMatchObject({
      error: { code: "mcp-cli.no-stdin", message: "mcp-cli has no stdin to read requests from" },
    });
  });

  it("AC6: --cwd is the folder the server is confined to: a call's own cwd is read from it", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-cmd-"));
    dirs.push(root);
    mkdirSync(join(root, "sub/inner"), { recursive: true });
    const call = (id: number) =>
      request(id, "tools/call", { name: "agboss_explain", arguments: { cwd: "inner" } });
    const result = (stdout: string): string =>
      JSON.stringify(replies(stdout)[0]?.result.structuredContent);

    const inSub = await serve(["--cwd", "sub"], root, [call(1)]);
    const inRoot = await serve([], root, [call(1)]);

    expect(result(inSub.stdout)).not.toContain("cwd-not-found");
    expect(result(inRoot.stdout)).toContain("cwd-not-found");
  });

  it("AC6: it serves until stdin ends, as the version of the project it is in, over the tools of the mode it was given", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-cmd-"));
    dirs.push(root);
    mkdirSync(join(root, "sub"));
    const lines = [
      request(1, "initialize", {}),
      request(2, "tools/list"),
      request(3, "tools/call", { name: "agboss_explain", arguments: { cwd: "." } }),
    ];

    const all = await serve(["--cwd", "sub"], root, lines);
    const readOnly = await serve(["--read-only"], root, [
      ...lines,
      request(4, "tools/call", { name: "agboss_explain", arguments: {} }),
    ]);

    const [init, list, call] = replies(all.stdout);
    expect(all.code).toBe(0);
    expect(init?.result.serverInfo).toEqual({
      name: "agboss",
      version: versionsAt(join(root, "sub")).cliVersion,
    });
    const names = (list?.result.tools as { name: string }[]).map((one) => one.name);
    expect(names).toContain("agboss_rename");
    expect(JSON.stringify(call?.result.structuredContent)).toContain('"command":"explain"');
    const readOnlyNames = (replies(readOnly.stdout)[1]?.result.tools as { name: string }[]).map(
      (one) => one.name,
    );
    const withoutCwd = JSON.stringify(replies(readOnly.stdout)[3]?.result.structuredContent);
    expect(withoutCwd).toContain('"command":"explain"');
    expect(withoutCwd).not.toContain("cwd-not-found");
    expect(readOnlyNames).not.toContain("agboss_rename");
    expect(readOnlyNames).toContain("agboss_explain");
    expect(readOnlyNames.length).toBeLessThan(names.length);
  });
});
