/**
 * #1626, #1625: the token of `agboss mcp-cli` is in no call's environment, whatever its variable is called: a name such as
 * `AGBOSS_OPS_TOKEN` would pass by its prefix, and any name would once a file of the project names it.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliIo } from "../../src/cli/context.js";
import { runCli } from "../../src/cli/run-cli.js";
import { freshRoot, removeRoots } from "../day2-project.js";
import { request } from "./talk.js";

const calls = vi.hoisted((): { io: CliIo; isRemote: boolean }[] => []);

vi.mock("../../src/mcp-cli/fresh-run.js", async (original) => ({
  ...(await original<typeof import("../../src/mcp-cli/fresh-run.js")>()),
  /** Notes what a process would be given, and starts none. */
  freshRunOf:
    ({ isRemote }: { readonly isRemote: boolean }) =>
    (_argv: readonly string[], io: CliIo) => {
      calls.push({ io, isRemote });
      return Promise.resolve(0);
    },
}));

const TOKEN = "token-value-0123456789-0123456789";
const URL_OF = "https://agents.example";

beforeEach(() => {
  calls.length = 0;
});
afterEach(removeRoots);

async function served(argv: readonly string[], env: NodeJS.ProcessEnv) {
  const cwd = freshRoot("remote-variables");
  writeFileSync(join(cwd, ".env.example"), "OPS_SECRET=\nPROJECT_KEY=\n");
  let stderr = "";
  const stdin = new PassThrough();
  stdin.end(
    `${JSON.stringify(request(1, "tools/call", { name: "agboss_health", arguments: {} }))}\n`,
  );
  await runCli(["mcp-cli", ...argv], {
    stdout: { write: () => undefined },
    stderr: { write: (text: string) => (stderr += text) },
    env: { ...env, PROJECT_KEY: "given" },
    cwd,
    registerTypeScript: false,
    stdin,
  });
  return { call: calls[0], stderr };
}

describe("#1626: the environment of a remote server's calls", () => {
  it.each(["AGBOSS_REMOTE_TOKEN", "AGBOSS_OPS_TOKEN", "OPS_SECRET"])(
    "holds no %s, and the call is told the remote beside it",
    async (name) => {
      const { call, stderr } = await served(["--remote", URL_OF, "--token-env", name], {
        [name]: TOKEN,
      });
      expect(call?.isRemote).toBe(true);
      expect(call?.io.remote).toEqual({
        base: `${URL_OF}/control/v1`,
        token: TOKEN,
        flags: [["token-env", name]],
      });
      expect(call?.io.env.PROJECT_KEY).toBe("given");
      expect(JSON.stringify([call?.io.env, call?.io.trustedEnv])).not.toContain(TOKEN);
      expect(stderr).not.toContain(TOKEN);
      expect(stderr).not.toContain("AGBOSS_REMOTE_URL");
    },
  );

  it("a server without --remote says that it ignores AGBOSS_REMOTE_URL, and its calls are local", async () => {
    const url = "https://user:secret@agents.example?key=hidden";
    const { call, stderr } = await served([], { AGBOSS_REMOTE_URL: url });
    expect([call?.isRemote, call?.io.remote]).toEqual([false, undefined]);
    expect(call?.io.env).not.toHaveProperty("AGBOSS_REMOTE_URL");
    expect(stderr).toContain("AGBOSS_REMOTE_URL (https://agents.example/) is set and ignored: ");
    expect(stderr).not.toMatch(/secret|hidden/u);
    expect((await served([], {})).stderr).toBe("");
  });
});
