/**
 * #1626 AC5: `agboss mcp-cli --remote <url>` serves the operator commands against one control plane, named with its token when the
 * server starts. A call says neither, and a command that cannot go there is no tool.
 */
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/run-cli.js";
import { ControlPlane, TOKENS } from "../operator/control-plane.js";
import { request } from "./talk.js";

let plane: ControlPlane;
beforeEach(async () => {
  plane = await new ControlPlane().start();
});
afterEach(async () => {
  await plane.stop();
});

interface Reply {
  readonly id?: number;
  readonly result?: {
    readonly tools?: readonly { readonly name: string }[];
    readonly structuredContent?: Readonly<Record<string, unknown>>;
  };
  readonly error?: { readonly message: string };
}

/**
 * `agboss mcp-cli <argv>` from the empty directory, asked `input`: how it ended, what it wrote and its replies. The input stays
 * open until every request is answered: a call still waiting for its turn when it closes is not run (`mcp-cli.input-ended`).
 */
async function serve(argv: string[], env: NodeJS.ProcessEnv, input: unknown[]) {
  let stdout = "";
  let stderr = "";
  const stdin = new PassThrough();
  let allAnswered = (): void => undefined;
  const answered = new Promise<void>((resolve) => {
    allAnswered = resolve;
  });
  const done = runCli(["mcp-cli", ...argv], {
    stdout: {
      write: (text: string) => {
        stdout += text;
        if (stdout.split("\n").length > input.length) allAnswered();
      },
    },
    stderr: { write: (text: string) => (stderr += text) },
    env,
    cwd: plane.cwd,
    registerTypeScript: false,
    stdin,
  });
  for (const line of input) stdin.write(`${JSON.stringify(line)}\n`);
  // a server that does not start answers nothing
  await Promise.race([answered, done]);
  stdin.end();
  const code = await done;
  const lines = code === 0 ? stdout.split("\n").filter((line) => line !== "") : [];
  return { code, stdout, stderr, replies: lines.map((line) => JSON.parse(line) as Reply) };
}

const call = (id: number, name: string, args: object) =>
  request(id, "tools/call", { name, arguments: args });
const ENV = { AGBOSS_REMOTE_TOKEN: TOKENS.ADMIN };

describe("#1626 AC5: agboss mcp-cli --remote", () => {
  it("runs a tool against the control plane, as the token's principal, from a folder with no project", async () => {
    plane.outcomes.set("steer", { executionId: "e1", steerId: "s1", unpaused: false });
    const { code, replies, stdout, stderr } = await serve(["--remote", plane.origin], ENV, [
      call(1, "agboss_steer", { args: ["t1", "go on"] }),
    ]);
    expect(code, stderr).toBe(0);
    expect(replies[0]?.result?.structuredContent).toMatchObject({ ok: true });
    expect(plane.calls.map((one) => [one.method, one.args])).toEqual([
      ["steer", ["t1", { instruction: "go on", actor: { id: "sre-alice" } }]],
    ]);
    expect(stdout + stderr).not.toContain(TOKENS.ADMIN);
  });

  it("offers only the commands that go to a control plane, and with --read-only only those that change nothing", async () => {
    const names = async (more: string[]) => {
      const served = await serve(["--remote", plane.origin, ...more], ENV, [
        request(1, "tools/list", {}),
      ]);
      return served.replies[0]?.result?.tools?.map((tool) => tool.name) ?? [];
    };
    const all = await names([]);
    expect(all).toEqual(
      expect.arrayContaining([
        "agboss_health",
        "agboss_pauses_answer",
        "agboss_threads_stop",
        "agboss_holds_lift",
        "agboss_steer",
        "agboss_erase_owner",
        "agboss_executions_export",
        "agboss_snapshots_activate",
      ]),
    );
    // they act on the server's own project, which the user did not name; a watch never returns
    for (const local of [
      "agboss_check",
      "agboss_test",
      "agboss_doctor",
      "agboss_db_status",
      "agboss_executions_fork",
    ])
      expect(all).not.toContain(local);
    expect(all).not.toContain("agboss_executions_watch");
    const reads = await names(["--read-only"]);
    expect(reads).toContain("agboss_holds_list");
    expect(reads).not.toContain("agboss_steer");
  });

  it("takes the token from the variable or the file its start names", async () => {
    plane.outcomes.set("listHeld", { items: [] });
    const byEnv = await serve(
      ["--remote", plane.origin, "--token-env", "OPS_TOKEN"],
      { OPS_TOKEN: TOKENS.VIEWER },
      [call(1, "agboss_holds_list", {})],
    );
    expect(byEnv.replies[0]?.result?.structuredContent).toMatchObject({ ok: true });
    expect(plane.calls).toHaveLength(1);

    const tokenFile = join(plane.cwd, "operator.token");
    writeFileSync(tokenFile, `${TOKENS.VIEWER}\n`, { mode: 0o600 });
    chmodSync(tokenFile, 0o600);
    const byFile = await serve(["--remote", plane.origin, "--token-file", tokenFile], {}, [
      call(1, "agboss_holds_list", {}),
    ]);
    expect(byFile.replies[0]?.result?.structuredContent).toMatchObject({ ok: true });
    expect(plane.calls).toHaveLength(2);

    const looseFile = join(plane.cwd, "loose.token");
    writeFileSync(looseFile, `${TOKENS.VIEWER}\n`, { mode: 0o644 });
    chmodSync(looseFile, 0o644);
    const refused = await serve(
      ["--remote", plane.origin, "--token-file", looseFile, "--json"],
      {},
      [],
    );
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      ok: false,
      error: { code: "remote.token-file-unsafe" },
    });
  });

  // each call is a process of its own: one test per call, not all of them within one test's time
  it.each([
    ["agboss_holds_list", { tenant: "acme" }],
    ["agboss_holds_cancel", { tenant: "acme", thread: "t1" }],
    ["agboss_threads_stop", { args: ["t1"], tenant: "acme" }],
    ["agboss_pauses_reassign", { args: ["p1"], tenant: "acme", assignee: ["bo"] }],
    ["agboss_snapshots_activate", { build: "b1" }],
    ["agboss_erase_owner", { tenant: "acme", owner: "u1" }],
    ["agboss_erase_cancel", { args: ["job-1"] }],
  ])(
    "T1: what %s recommends names the server's remote and token source, never the token",
    async (name, args) => {
      const heldAt = new Date("2026-01-01T00:00:00.000Z");
      const held = { executionId: "e1", tenantId: "acme", reason: "no-compatible-build", heldAt };
      plane.outcomes.set("listHeld", { items: [{ ...held, holdEpoch: 1 }] });
      plane.outcomes.set("eraseData", {
        ...{
          jobId: "job-1",
          status: "running",
          selector: { tenantId: "acme" },
          unfinishedUndo: [],
        },
      });

      const { replies, stdout, stderr } = await serve(
        ["--remote", plane.origin, "--token-env", "OPS_TOKEN"],
        { OPS_TOKEN: TOKENS.ADMIN },
        [call(1, name, args)],
      );

      const said = JSON.stringify(replies[0]?.result?.structuredContent);
      const commands = [...said.matchAll(/"(?:nextCommand|recommendedCommand)":"([^"]*)"/gu)];
      expect(commands.length).toBeGreaterThan(0);
      const remote = `--remote ${plane.origin}/control/v1 --token-env OPS_TOKEN`;
      for (const [, command] of commands) expect(command).toContain(remote);
      expect(stdout + stderr).not.toContain(TOKENS.ADMIN);
    },
  );

  it("answers calls that run beside each other, each under its own id", async () => {
    plane.outcomes.set("listHeld", { items: [] });
    const { replies } = await serve(["--remote", plane.origin], ENV, [
      call(1, "agboss_holds_list", {}),
      call(2, "agboss_erase_cancel", { args: ["job-1"] }),
    ]);
    const saidTo = (id: number) =>
      JSON.stringify(replies.find((one) => one.id === id)?.result?.structuredContent);
    expect(replies).toHaveLength(2);
    expect(saidTo(1)).not.toContain("job-1");
    expect(saidTo(2)).toContain("job-1");
  });

  it.each(["remote", "token-env", "token-file"])("refuses %s in a call", async (name) => {
    const { replies } = await serve(["--remote", plane.origin], ENV, [
      call(1, "agboss_holds_list", { [name]: "elsewhere" }),
    ]);
    expect(replies[0]?.error?.message).toContain("a call does not say where a command goes");
    expect(plane.asked).toEqual([]);
  });

  it.each([
    [["--remote", "https://agents.example"], {}, "remote.token-missing"],
    [["--remote", "http://agents.example"], ENV, "remote.insecure-url"],
    [["--remote", "nowhere"], ENV, "remote.url-invalid"],
  ])("%j does not start a server: %j", async (argv, env, code) => {
    const { code: exit, stdout } = await serve([...argv, "--json"], env, []);
    expect(exit).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, error: { code } });
  });

  it("without --remote it stays on the project, whatever the environment names", async () => {
    const env = { ...ENV, AGBOSS_REMOTE_URL: plane.origin };
    const { replies } = await serve([], env, [call(1, "agboss_holds_list", {})]);
    expect(replies[0]?.result?.structuredContent).toMatchObject({ ok: false });
    expect(plane.asked).toEqual([]);
  });

  it("says of a change that ran unaudited what the command says", async () => {
    plane.infrastructure.isLogTaking = false;
    plane.outcomes.set("stop", { threadId: "t1" });
    const { replies } = await serve(["--remote", plane.origin], ENV, [
      call(1, "agboss_threads_stop", { args: ["t1"], yes: true }),
    ]);
    expect(replies[0]?.result?.structuredContent).toMatchObject({ ok: true, auditDegraded: true });
  });
});
