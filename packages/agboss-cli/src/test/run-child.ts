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

/** Ends the child and every process of its group. */
function endGroup(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) return;
  try {
    // a negative id is the group; Windows has none, and there the child alone is ended
    process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
  } catch {
    // no process of the group is left
  }
}

/** Runs `node <argv…>` to its end, to its time limit or until the command is told to stop. */
export function runChild({ argv, cwd, env, timeoutMs, forward }: ChildCall): Promise<ChildEnd> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, {
      cwd,
      env,
      // the channel is how the proofs' process learns that this one is gone, however it ended
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      detached: process.platform !== "win32",
    });
    let timedOut = false;
    let stoppedBy: NodeJS.Signals | undefined;
    const stop = (signal: NodeJS.Signals): void => {
      stoppedBy = signal;
      endGroup(child);
    };
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            endGroup(child);
          }, timeoutMs);
    const settled = (): void => {
      clearTimeout(timer);
      for (const signal of STOPS) process.off(signal, stop);
    };
    for (const signal of STOPS) process.on(signal, stop);
    const pass = (chunk: Buffer): void => {
      forward(chunk.toString("utf8"));
    };
    child.stdout?.on("data", pass);
    child.stderr?.on("data", pass);
    child.on("error", (error) => {
      settled();
      reject(error);
    });
    child.on("exit", () => {
      endGroup(child);
      // a process that left the group may still hold the pipes: past its end the child is not waited for
      if (timedOut || stoppedBy !== undefined) {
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
