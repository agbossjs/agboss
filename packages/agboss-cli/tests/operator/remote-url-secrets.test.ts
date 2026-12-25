/**
 * #1626: a secret in the URL of a remote is refused before the command prints, asks or sends anything, and no line says it
 * again; the command suggested next says where the token is, however the remote was named.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { agboss, envelope } from "../cli/agboss.js";
import { ERASE, EXECUTIONS, HOLDS, PAUSES, REST, THREADS } from "../cli/option-reach.js";

const CWD = mkdtempSync(join(tmpdir(), "agboss-remote-secrets-"));
const SECRET = "FAKE-SECRET";
const URLS = {
  credentials: `https://ops:${SECRET}@agents.example`,
  "a user name": `https://${SECRET}@agents.example`,
  "a query": `https://agents.example?token=${SECRET}`,
  "a fragment": `https://agents.example#${SECRET}`,
};

async function called(argv: readonly string[], env: Readonly<Record<string, string>> = {}) {
  const sent = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}", { status: 500 })));
  const call = await agboss([...argv, "--json"], CWD, env, false, { fetch: sent });
  const { error } = envelope(call) as {
    readonly error?: { readonly code: string; readonly nextCommand?: string };
  };
  return { printed: call.stdout + call.stderr, error, exit: call.code, sent };
}

/** The call as the table has it, and unconfirmed: then the refusal suggests a command, with the options given. */
const waysOf = (base: readonly string[]): readonly (readonly string[])[] => [
  base,
  base.filter((word) => word !== "--yes" && word !== "--dry-run"),
];

const COMMANDS = {
  ...HOLDS,
  ...PAUSES,
  ...THREADS,
  ...EXECUTIONS,
  ...ERASE,
  ...REST,
  "mcp-cli": { base: [] },
};

describe("#1626: a secret in the remote's URL is refused and not repeated", () => {
  // `executions fork` is local-only and calls `refuseRemote` (#1621, #1626, 016ea9ee3)
  const remoteCommands = Object.entries(COMMANDS).filter(
    ([command]) => command !== "executions fork",
  );

  it.each(remoteCommands)("agboss %s", async (command, { base }) => {
    for (const [what, url] of Object.entries(URLS)) {
      for (const options of waysOf(base)) {
        const byOption = await called([...command.split(" "), ...options, "--remote", url]);
        expect(byOption.printed, what).not.toContain(SECRET);
        expect([byOption.exit, byOption.error?.code], what).toEqual([2, "remote.url-invalid"]);
        expect(byOption.sent).not.toHaveBeenCalled();
      }
    }
  });

  it.each(remoteCommands.filter(([command]) => command !== "mcp-cli"))(
    "agboss %s, named by AGBOSS_REMOTE_URL",
    async (command, { base }) => {
      for (const [what, url] of Object.entries(URLS)) {
        for (const options of waysOf(base)) {
          const byVariable = await called([...command.split(" "), ...options], {
            AGBOSS_REMOTE_URL: url,
          });
          expect(byVariable.printed, what).not.toContain(SECRET);
          expect([byVariable.exit, byVariable.error?.code], what).toEqual([
            2,
            "remote.url-invalid",
          ]);
          expect(byVariable.sent).not.toHaveBeenCalled();
        }
      }
    },
  );

  it("a token given as the name of its variable is refused and not repeated", async () => {
    const token = `eyJhbGciOiJub25lIn0.${SECRET}.x`;
    const { printed, error, exit } = await called(["threads", "stop", "t1", "--token-env", token], {
      AGBOSS_REMOTE_URL: "https://agents.example",
    });
    expect([exit, error?.code]).toEqual([2, "usage.option-value"]);
    expect(printed).not.toContain(SECRET);
  });
});

describe("#1626: the suggested command keeps where the token is when AGBOSS_REMOTE_URL names the remote", () => {
  const env = { AGBOSS_REMOTE_URL: "http://10.0.0.7:9" };

  it.each([
    ["--token-env OPS_TOKEN --allow-insecure-http"],
    ["--token-file ops.token --allow-insecure-http"],
    ["--token-stdin --allow-insecure-http"],
  ])("%s", async (options) => {
    for (const command of [
      "threads stop t1",
      "holds cancel --thread t1",
      "erase owner --tenant acme --owner o1",
      "snapshots activate --build b1",
    ]) {
      const { error } = await called([...command.split(" "), ...options.split(" ")], env);
      expect(error?.code, command).toBe("usage.confirmation-required");
      expect(error?.nextCommand, command).toBe(`agboss ${command} ${options} --dry-run`);
    }
  });
});
