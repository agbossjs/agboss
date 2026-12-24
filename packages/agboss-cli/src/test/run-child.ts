import { spawn, type ChildProcess } from "node:child_process";

/**
 * A child process of `agboss test` (#1625): the project's vitest, or the proofs of a workflow with no test. It leads a
 * process group of its own, and the group is ended with it: at the time limit, when the command itself is told to stop, and
 * when the child is done — a process the project's code started neither outlives the command nor keeps it waiting.
 */

export interface ChildCall {
  /** The arguments of `node`. */
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Ended after this many milliseconds; no limit when undefined. */
  readonly timeoutMs: number | undefined;
  /** Where its stdout and stderr go: never to the command's own stdout. */
  readonly forward: (text: string) => void;
  /** Ends the child when it is aborted; a child is not started once it is. */
  readonly signal?: AbortSignal;
  /**
   * How long the child has, told to stop (SIGTERM), before its group is killed: one that waits on a child of its own ends
   * that one's group first. Killed at once when undefined.
   */
  readonly graceMs?: number;
}

export interface ChildEnd {
  readonly status: number | null;
  /** The signal that ended the child, when one did. */
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  /** The signal the command itself got while the child ran: `rethrowStop` once the files are cleaned up. */
  readonly stoppedBy: NodeJS.Signals | undefined;
}

const STOPS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Signals the child and every process of its group. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const { pid } = child;
  if (pid === undefined) return;
  try {
    // a negative id is the group; Windows has none, and there the child alone is ended
    process.kill(process.platform === "win32" ? pid : -pid, signal);
  } catch {
    // no process of the group is left
  }
}

/** What ends the child's group: at once, or `graceMs` after it was told to stop. */
function enderOf(child: ChildProcess, graceMs: number | undefined) {
  let killing: NodeJS.Timeout | undefined;
  const kill = (): void => {
    clearTimeout(killing);
    signalGroup(child, "SIGKILL");
  };
  const end = (): void => {
    if (graceMs === undefined) {
      kill();
      return;
    }
    if (killing !== undefined) return;
    signalGroup(child, "SIGTERM");
    killing = setTimeout(kill, graceMs);
  };
  return { end, kill };
}

/** Passes on what the child prints, on either stream. */
function forwardOutput(child: ChildProcess, forward: (text: string) => void): void {
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (chunk: Buffer) => {
      forward(chunk.toString("utf8"));
    });
}

/** Runs `node <argv…>` to its end, to its time limit or until the command, or the caller's signal, stops it. */
export function runChild(call: ChildCall): Promise<ChildEnd> {
  const { argv, cwd, env, timeoutMs, forward, signal: cancelled, graceMs } = call;
  return new Promise((resolve, reject) => {
    cancelled?.throwIfAborted();
    const child = spawn(process.execPath, argv, {
      cwd,
      env,
      // the channel is how the proofs' process learns that this one is gone, however it ended
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      detached: process.platform !== "win32",
    });
    const { end, kill } = enderOf(child, graceMs);
    let timedOut = false;
    let stoppedBy: NodeJS.Signals | undefined;
    const stop = (signal: NodeJS.Signals): void => {
      stoppedBy = signal;
      end();
    };
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            end();
          }, timeoutMs);
    const settled = (): void => {
      clearTimeout(timer);
      cancelled?.removeEventListener("abort", end);
      for (const signal of STOPS) process.off(signal, stop);
    };
    cancelled?.addEventListener("abort", end, { once: true });
    for (const signal of STOPS) process.on(signal, stop);
    forwardOutput(child, forward);
    child.on("error", (error) => {
      settled();
      reject(error);
    });
    child.on("exit", () => {
      kill();
      // a process that left the group may still hold the pipes: past its end the child is not waited for
      if (timedOut || stoppedBy !== undefined || cancelled?.aborted === true) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    });
    child.on("close", (status, signal) => {
      settled();
      resolve({ status, signal, timedOut, stoppedBy });
    });
  });
}

/** What a child ended with, as a sentence says it: `exited 3`, `was ended by SIGKILL`. */
export const endOf = ({ status, signal }: Pick<ChildEnd, "status" | "signal">): string =>
  signal === null ? `exited ${String(status)}` : `was ended by ${signal}`;

/** Gives the command the signal it was told to stop with, now that nothing of the child is left; nothing when it got none. */
export function rethrowStop({ stoppedBy }: ChildEnd): void {
  if (stoppedBy !== undefined) process.kill(process.pid, stoppedBy);
}
