import { Worker } from "node:worker_threads";

/**
 * Ends the process of a tool call once the server is gone, whatever the call is doing (#1625): code that never yields sees no
 * event of its own process, so a thread beside it looks. It asks only whether the server still runs; a call's time limit and
 * its cancellation are the server's to keep.
 */

/** How often the thread looks for the server. */
const EVERY_MS = 500;

/** What the thread runs: plain JavaScript, so it starts the same from source and compiled. */
const WATCH = `
const { workerData } = require("node:worker_threads");
const { server, target, graceMs, everyMs } = workerData;
const isGone = () => {
  if (process.ppid !== server) return true;
  try { process.kill(server, 0); return false; } catch (error) { return error.code === "ESRCH"; }
};
const timer = setInterval(() => {
  if (!isGone()) return;
  clearInterval(timer);
  // the call's own thread tells the group to stop, when it can: this is for when it cannot
  setTimeout(() => process.kill(target, "SIGKILL"), graceMs);
}, everyMs);
`;

/** What the signals of a call's end go to: its process group; Windows has none, and there the process alone is ended. */
export const GROUP = process.platform === "win32" ? process.pid : -process.pid;

/** Starts the thread; it does not keep the process running. */
export function watchServer(graceMs: number): void {
  new Worker(WATCH, {
    eval: true,
    execArgv: [],
    workerData: { server: process.ppid, target: GROUP, graceMs, everyMs: EVERY_MS },
  }).unref();
}
