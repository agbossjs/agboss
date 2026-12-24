/** #1625 (review of #1810, M1 and M2) — what a child process of `agboss test` leaves behind when it, or the command, is ended. */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { endOf, runChild } from "../../src/test/run-child.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Resolves once `file` is in `root`. */
const written = (root: string, file: string): Promise<string> =>
  new Promise((resolve) => {
    const read = (): void => {
      const path = join(root, file);
      const text = existsSync(path) ? readFileSync(path, "utf8") : "";
      if (text === "") return;
      watcher.close();
      resolve(text);
    };
    const watcher = watch(root, read);
    read();
  });

/** Resolves once no process has the id (a killed one is gone when its parent, or the system, has reaped it). */
const gone = async (pid: number): Promise<void> => {
  while (isAlive(pid)) await new Promise((resolve) => setImmediate(resolve));
};

/** A child that starts a process of its own on the same pipes, says its id and never ends. */
const HOLDS = `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const made = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
writeFileSync("pids", process.pid + " " + made.pid);
`;

describe("a child process of agboss test", () => {
  it("M2: at its time limit it ends with the processes it started, which hold its pipes", async () => {
    const root = freshRoot("child-limit");
    writeFiles(root, { "holds.mjs": `${HOLDS}setInterval(() => {}, 1000);\n` });

    const end = await runChild({
      argv: ["holds.mjs"],
      cwd: root,
      env: { PATH: process.env.PATH },
      timeoutMs: 3000,
      forward: () => undefined,
    });

    expect(end).toMatchObject({ timedOut: true, stoppedBy: undefined });
    const [, made = ""] = readFileSync(join(root, "pids"), "utf8").split(" ");
    await gone(Number(made));
  }, 30_000);

  it("a child that is done does not wait for a process it left behind, and takes it along", async () => {
    const root = freshRoot("child-left");
    writeFiles(root, { "leaves.mjs": `${HOLDS}process.exit(4);\n` });

    const end = await runChild({
      argv: ["leaves.mjs"],
      cwd: root,
      env: { PATH: process.env.PATH },
      timeoutMs: undefined,
      forward: () => undefined,
    });

    expect(end).toEqual({ status: 4, signal: null, timedOut: false, stoppedBy: undefined });
    const [, made = ""] = readFileSync(join(root, "pids"), "utf8").split(" ");
    await gone(Number(made));
  }, 30_000);

  it("a child that is done does not wait for a daemon that left the group and still holds its pipes", async () => {
    const root = freshRoot("child-daemon");
    writeFiles(root, {
      // the daemon ends by itself, long after the child must have been given up on
      "leaves.mjs": `import { spawn } from "node:child_process";
console.log("said before the end");
spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit", detached: true }).unref();
`,
    });
    let said = "";

    const end = await runChild({
      argv: ["leaves.mjs"],
      cwd: root,
      env: { PATH: process.env.PATH },
      timeoutMs: undefined,
      drainMs: 200,
      forward: (text) => (said += text),
    });

    expect(end).toMatchObject({ status: 0, timedOut: false });
    expect(said).toBe("said before the end\n");
  }, 10_000);

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)(
    "M1: %s to the command ends the proofs' process, removes its folder and ends the command by the same signal",
    async (signal) => {
      const root = freshRoot(`child-${signal}`);
      const temporary = freshRoot(`child-tmp-${signal}`);
      const source = (file: string): string =>
        JSON.stringify(new URL(`../../src/test/${file}`, import.meta.url).href);
      // the sealed process writes in its temporary folder only: it says it runs on its stdout
      writeFiles(root, {
        "entry.mjs": "console.log(process.pid); setInterval(() => {}, 1000);\n",
        "command.ts": `import { writeFileSync } from "node:fs";
import { runProofs } from ${source("run-proofs.ts")};
await runProofs(
  { application: "none", targets: [], fuzz: true, chaos: false },
  { cwd: ${JSON.stringify(root)}, env: process.env, timeoutMs: undefined, forward: (text) => writeFileSync("pid", text) },
  [${JSON.stringify(join(root, "entry.mjs"))}],
);
`,
      });
      const command = spawn(process.execPath, ["--import", "tsx", "command.ts"], {
        cwd: root,
        env: { PATH: process.env.PATH, TMPDIR: temporary },
        stdio: "ignore",
      });
      const ended = new Promise((resolve) => {
        command.on("exit", (_code, by) => {
          resolve(by);
        });
      });
      const pid = Number(await written(root, "pid"));

      command.kill(signal);

      expect(await ended).toBe(signal);
      await gone(pid);
      expect(readdirSync(temporary).filter((name) => name.startsWith("agboss-"))).toEqual([]);
    },
    60_000,
  );

  it("M1: the signal is in the end, the child's process is gone, and the command's own handling is as it was", async () => {
    const root = freshRoot("child-stop");
    writeFiles(root, { "holds.mjs": `${HOLDS}setInterval(() => {}, 1000);\n` });
    const before = process.listenerCount("SIGHUP");

    const running = runChild({
      argv: ["holds.mjs"],
      cwd: root,
      env: { PATH: process.env.PATH },
      timeoutMs: undefined,
      forward: () => undefined,
    });
    const pids = (await written(root, "pids")).split(" ").map(Number);
    process.emit("SIGHUP", "SIGHUP");

    expect(await running).toEqual({
      status: null,
      signal: "SIGKILL",
      timedOut: false,
      stoppedBy: "SIGHUP",
    });
    for (const pid of pids) await gone(pid);
    expect(process.listenerCount("SIGHUP")).toBe(before);
  }, 30_000);

  it("L8: an end is told as an exit code or as the signal's name", () => {
    expect(endOf({ status: 3, signal: null })).toBe("exited 3");
    expect(endOf({ status: null, signal: "SIGSEGV" })).toBe("was ended by SIGSEGV");
  });
});
