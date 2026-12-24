/**
 * #1625 — `agboss mcp-cli` answers for the code on disk: a file edited between two calls is read again. A call that loads
 * the project's code runs in a process of its own, ended with everything it started when the client cancels it, when it
 * takes too long and when the server is told to stop; it sees the variables the project names, and no other.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { endServers, gone, serverOn, soundProject, written } from "./live-server.js";

afterEach(endServers);

/** Module code that starts a process on the same pipes, says both ids and never lets the module finish loading. */
const HANGS = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const made = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
writeFileSync("pids", [process.pid, made.pid].join(" "));
await new Promise((resolve) => setInterval(resolve, 2 ** 30));
`;
const pidsOf = async (root: string): Promise<number[]> =>
  (await written(root, "pids")).split(" ").map(Number);

describe("AC6: a tool answers for the code on disk", () => {
  it("AC6: agboss_check after an edit judges the edited code, not the code the server loaded first", async () => {
    const { root, file, sound } = soundProject();
    const server = serverOn(root);
    const before = await server.call(1, "agboss_check");
    // a finish named like no finish: [name.kind-suffix]
    writeFileSync(file, sound.replace('"looked-workflow-finish"', '"looked"'));

    const after = await server.call(2, "agboss_check");
    writeFileSync(file, sound);
    const mended = await server.call(3, "agboss_check");

    expect(before).toMatchObject({ ok: true });
    expect(after).toMatchObject({ ok: false, error: { code: "check.failed" } });
    expect(mended).toMatchObject({ ok: true });
  }, 120_000);

  it("AC6: a file saved half way is an error that names it, never the verdict on the code before", async () => {
    const { root, file, sound } = soundProject();
    const server = serverOn(root);
    const before = await server.call(1, "agboss_check");
    writeFileSync(file, sound.slice(0, sound.lastIndexOf("@Application(") + 30));

    const torn = await server.call(2, "agboss_check");
    writeFileSync(file, "");
    const empty = await server.call(3, "agboss_check");

    expect(before).toMatchObject({ ok: true });
    for (const one of [torn, empty]) {
      expect(one).toMatchObject({ ok: false });
      expect(JSON.stringify(one.error)).toContain("pay.application.ts");
    }
  }, 120_000);
});

describe("AC6: the process of a call ends with it", () => {
  it("AC6: a cancelled call ends its process and what that started, is not answered, and the server goes on", async () => {
    const { root, file, sound } = soundProject();
    const server = serverOn(root);
    writeFileSync(file, HANGS + sound);
    void server.call(1, "agboss_check");
    const pids = await pidsOf(root);

    const pong = await server.ask(2, "ping");
    server.notify("notifications/cancelled", { requestId: 1, reason: "the user stopped it" });
    await gone(pids);
    writeFileSync(file, sound);
    const next = await server.call(3, "agboss_check");

    expect(pong.result).toEqual({});
    expect(next).toMatchObject({ ok: true });
    expect(server.answered()).toEqual([2, 3]);
  }, 120_000);

  it("AC6: a cancelled agboss_test ends the project's vitest too, which leads a group of its own", async () => {
    const { root } = soundProject();
    writeFileSync(
      join(root, "slow.test.ts"),
      `import { writeFileSync } from "node:fs";
import { it } from "vitest";
it("never ends", async () => {
  writeFileSync("pids", [process.pid, process.ppid].join(" "));
  await new Promise((resolve) => setInterval(resolve, 2 ** 30));
}, 2 ** 30);
`,
    );
    const server = serverOn(root);
    void server.call(1, "agboss_test", { args: ["slow.test.ts"] });
    const pids = await pidsOf(root);

    server.notify("notifications/cancelled", { requestId: 1 });

    await expect(gone(pids)).resolves.toBeUndefined();
  }, 120_000);

  it("AC6: a call that outlasts --call-timeout is ended with what it started and says so", async () => {
    const { root, file, sound } = soundProject();
    writeFileSync(file, HANGS + sound);
    const server = serverOn(root, ["--call-timeout", "15000"]);

    const answer = await server.call(1, "agboss_check");
    await gone(await pidsOf(root));

    expect(answer).toMatchObject({
      ok: false,
      command: "check",
      error: { code: "mcp-cli.timeout", message: expect.stringContaining("15000 ms") as string },
    });
  }, 120_000);

  it("AC6: a server told to stop, or killed, leaves no process of a call behind", async () => {
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const { root, file, sound } = soundProject();
      writeFileSync(file, HANGS + sound);
      const server = serverOn(root);
      void server.call(1, "agboss_check");
      const pids = await pidsOf(root);

      server.process.kill(signal);

      await expect(gone(pids)).resolves.toBeUndefined();
    }
  }, 120_000);
});

describe("AC6: the variables of a call", () => {
  it("AC6: a call sees what the project names and what the system needs; the rest of the server's environment stays with the server", async () => {
    const { root, file, sound } = soundProject();
    writeFileSync(
      file,
      `import { writeFileSync } from "node:fs";
writeFileSync("seen", JSON.stringify(process.env));
export const named = process.env.NAMED_IN_CODE;
${sound}`,
    );
    writeFileSync(join(root, ".env.example"), "NAMED_IN_EXAMPLE=\n");
    const server = serverOn(root, [], {
      ...process.env,
      NAMED_IN_CODE: "code",
      NAMED_IN_EXAMPLE: "example",
      ANOTHER_TEAMS_TOKEN: "secret",
    });

    await server.call(1, "agboss_check");
    const seen = JSON.parse(await written(root, "seen")) as NodeJS.ProcessEnv;

    expect(seen).toMatchObject({
      NAMED_IN_CODE: "code",
      NAMED_IN_EXAMPLE: "example",
      PATH: process.env.PATH,
      HOME: process.env.HOME,
    });
    expect(seen).not.toHaveProperty("ANOTHER_TEAMS_TOKEN");
  }, 120_000);
});
