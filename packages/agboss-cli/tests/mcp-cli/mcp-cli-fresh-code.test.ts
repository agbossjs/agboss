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

/** A process that ignores SIGTERM. */
const STUBBORN = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const made = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); require('fs').writeFileSync('pids', process.ppid + ' ' + process.pid)"], { stdio: "ignore" });
`;
const NEVER = "await new Promise((resolve) => setInterval(resolve, 2 ** 30));\n";

describe("AC6: nothing of a call outlives its server", () => {
  it.each([
    ["a process that ignores SIGTERM", `${STUBBORN}${NEVER}`],
    [
      "a call that never yields",
      `${HANGS.split("await")[0] ?? ""}for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);\n`,
    ],
  ])(
    "AC6: %s is gone soon after the server is killed",
    async (_what, code) => {
      const { root, file, sound } = soundProject();
      writeFileSync(file, code + sound);
      const server = serverOn(root, ["--stop-grace", "500"]);
      void server.call(1, "agboss_check");
      const pids = await pidsOf(root);

      server.process.kill("SIGKILL");

      await expect(gone(pids)).resolves.toBeUndefined();
    },
    60_000,
  );

  it("AC6: the end of stdin stops the waiting calls at once and the running one after its grace, says so to a client that still reads, and ends the server", async () => {
    const { root, file, sound } = soundProject();
    writeFileSync(file, HANGS + sound);
    const server = serverOn(root, ["--input-grace", "1000", "--stop-grace", "500"]);
    const ended = new Promise((resolve) => server.process.once("exit", resolve));
    const running = server.call(1, "agboss_check");
    const pids = await pidsOf(root);
    // it writes, so it waits for the one that runs
    const waiting = server.call(2, "agboss_rename", { args: ["look-workflow", "see-workflow"] });
    await server.ask(3, "ping");

    server.process.stdin?.end();

    expect(await waiting).toMatchObject({ ok: false, error: { code: "mcp-cli.input-ended" } });
    expect(await running).toMatchObject({ ok: false, error: { code: "mcp-cli.input-ended" } });
    expect(server.answered()).toEqual([3, 2, 1]);
    expect(await ended).toBe(0);
    await gone(pids);
  }, 60_000);

  it("AC6: a call that is running when stdin ends is answered when it ends in time", async () => {
    const { root } = soundProject();
    const server = serverOn(root, ["--input-grace", "50000"]);

    const answer = server.call(1, "agboss_check");
    server.process.stdin?.end();

    expect(await answer).toMatchObject({ ok: true });
  }, 60_000);

  it("AC6: the arguments of a call are on no command line, and a large one is no error", async () => {
    const { root, file, sound } = soundProject();
    writeFileSync(
      file,
      `import { writeFileSync } from "node:fs";\nwriteFileSync("argv", JSON.stringify(process.argv));\n${sound}`,
    );
    const server = serverOn(root);
    const input = JSON.stringify({ password: "hunter2", more: "x".repeat(1_500_000) });

    const answer = await server.call(1, "agboss_run", { args: ["look-workflow"], input });

    expect(await written(root, "argv")).not.toContain("hunter2");
    expect(answer).toMatchObject({ command: "run" });
    expect(JSON.stringify(answer.error ?? "")).not.toContain("E2BIG");
  }, 60_000);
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
