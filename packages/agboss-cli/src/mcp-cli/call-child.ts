import { writeFileSync } from "node:fs";
import { openStoragesForReading } from "@agboss/core/internal";
import { runCli } from "../cli/run-cli.js";
import { isPlaced, REMOTE_MISSING } from "./call-remote.js";
import { GROUP, watchServer } from "./call-watch.js";
import { failure } from "./failed-envelope.js";
import type { CallRequest } from "./fresh-run.js";
import { withStdoutIsolated } from "./stdout-isolated.js";

/**
 * The entry of the process one tool call runs in (#1625): the file it answers in is its first argument. The command line
 * comes over the channel to the server: an argument may hold a secret, and every user of a machine can read a process's
 * arguments. What the project's code prints on stdout goes to stderr; the command's own output, its envelope, goes in the file.
 */

const [file = ""] = process.argv.slice(2);

/** Whether the server is gone: this process then stays until its group is killed. */
let isOrphan = false;

// told to stop, the process ends when its own thread is free: a file that is being written is whole. A command that waits on
// a process of its own ends that one first, on the same signal, and passes it on.
process.on("SIGTERM", () => {
  if (!isOrphan && process.listenerCount("SIGTERM") === 1) process.exit(143);
});

const request = await new Promise<CallRequest>((resolve) => {
  process.once("message", resolve);
});
const { argv, graceMs, readOnly, remote } = request;
watchServer(graceMs);
process.once("disconnect", () => {
  isOrphan = true;
  setTimeout(() => process.kill(GROUP, "SIGKILL"), graceMs);
  process.kill(GROUP, "SIGTERM");
});

if (!isPlaced(request)) {
  const words = argv.slice(
    0,
    argv.findIndex((one) => one.startsWith("-")),
  );
  const refused = failure(words.join(" "), REMOTE_MISSING.code, REMOTE_MISSING.message);
  writeFileSync(file, JSON.stringify(refused));
  process.exit(0);
}

// before any code of the project runs, and for all of it: a new command is covered without being told
if (readOnly) openStoragesForReading();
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
    ...(remote === null ? {} : { remote }),
  }),
);
writeFileSync(file, output);
// a socket or a timer the project's code left open does not keep the call waiting
process.exit(0);
