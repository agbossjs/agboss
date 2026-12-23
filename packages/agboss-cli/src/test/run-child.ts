import { spawn } from "node:child_process";

/** A child process of `agboss test` (#1625): the project's vitest, or the proofs of a workflow with no test. */

export interface ChildCall {
  /** The arguments of `node`. */
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Killed after this many milliseconds; no limit when undefined. */
  readonly timeoutMs: number | undefined;
  /** Where its stdout and stderr go: never to the command's own stdout. */
  readonly forward: (text: string) => void;
}

export interface ChildEnd {
  readonly status: number | null;
  readonly timedOut: boolean;
}

/** Runs `node <argv…>` to its end, or to its time limit. */
export function runChild({ argv, cwd, env, timeoutMs, forward }: ChildCall): Promise<ChildEnd> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, timeoutMs);
    const pass = (chunk: Buffer): void => {
      forward(chunk.toString("utf8"));
    };
    child.stdout.on("data", pass);
    child.stderr.on("data", pass);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, timedOut });
    });
  });
}
