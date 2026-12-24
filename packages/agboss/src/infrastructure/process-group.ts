import type { ChildProcess, SpawnOptions } from "node:child_process";

/**
 * A child process that leads a process group of its own, so that what it started (an MCP server, a tool) is reached with it. Windows has
 * no such groups, and `detached` would open a console there: only the process itself is signalled.
 */
export const OWN_GROUP: Pick<SpawnOptions, "detached"> = {
  detached: process.platform !== "win32",
};

/**
 * Signals the group of `child`, started with `OWN_GROUP`. Nothing once this process saw it exit: its id may be another process's by then,
 * and until then the system keeps it. A process that made a group of its own is not in this one.
 */
export function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

/**
 * Ends what is left of the group of `child`, at its `exit` event and not later: the group's id is not given to another while it has a
 * member, and an empty one refuses the signal.
 */
export function killRestOf(child: ChildProcess): void {
  if (child.pid === undefined || process.platform === "win32") return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // nothing is left of it
  }
}
