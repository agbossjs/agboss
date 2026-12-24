import { writeFileSync } from "node:fs";
import { runCli } from "../cli/run-cli.js";
import { withStdoutIsolated } from "./stdout-isolated.js";

/**
 * The entry of the process one tool call runs in (#1625): the file it answers in is its first argument, the command line the
 * rest. What the project's code prints on stdout goes to stderr; the command's own output, its envelope, goes in the file.
 */

/** How long what the call started has to end by itself once the server is gone. */
const GRACE_MS = 2000;

const [file = "", ...argv] = process.argv.slice(2);

/** Signals this process and every process of its group. */
const endGroup = (signal: NodeJS.Signals): void => {
  process.kill(process.platform === "win32" ? process.pid : -process.pid, signal);
};

// the server is gone, however it ended: a command that waits on a process of its own ends that one on SIGTERM
process.once("disconnect", () => {
  setTimeout(endGroup, GRACE_MS, "SIGKILL");
  endGroup("SIGTERM");
});

let output = "";
// before any `.env` of the project is read into it
const trustedEnv = { ...process.env };
await withStdoutIsolated(() =>
  runCli(argv, {
    stdout: { write: (text: string) => (output += text) },
    stderr: process.stderr,
    env: process.env,
    trustedEnv,
    cwd: process.cwd(),
    stdinIsTTY: false,
  }),
);
writeFileSync(file, output);
// a socket or a timer the project's code left open does not keep the call waiting
process.exit(0);
