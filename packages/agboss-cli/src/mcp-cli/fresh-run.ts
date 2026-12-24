import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliIo } from "../cli/context.js";
import { isPlaced, REMOTE_MISSING, type CallPlace } from "./call-remote.js";
import { moduleEntryOf } from "../test/child-entry.js";
import { endOf, rethrowStop, runChild, type ChildEnd } from "../test/run-child.js";

/**
 * A tool call in a process of its own (#1625), started without a shell: a module once loaded stays what it was, so the
 * server's own process would answer for the code as it was at the first call. The process and everything it started end with
 * the call: when it is done, cancelled or over its time, and when the server stops.
 */

/** What ends a call that wrote no envelope: its code and what happened, for the envelope that says so. */
export class CallFailure extends Error {
  override name = "CallFailure";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** What the process of a call is sent. */
export interface CallRequest extends CallPlace {
  readonly argv: readonly string[];
  /** How long it, and what it started, has to end by itself once the server is gone. */
  readonly graceMs: number;
  /** The server is a `--read-only` one: the call opens every storage for reading. */
  readonly readOnly: boolean;
}

export interface FreshLimits {
  /** Whether the calls may only read (`--read-only`). */
  readonly readOnly: boolean;
  /** Whether the calls go to the control plane of `--remote`: one that is not told which is refused. */
  readonly isRemote: boolean;
  readonly timeoutMs: number;
  /** The most bytes of an envelope, and of what the call prints besides. */
  readonly maxOutput: number;
  /** How long a call that is told to stop has to end by itself, with what it started, before it is killed. */
  readonly graceMs: number;
  /** How long the output of a call that is done may still be held open, by a daemon it left. */
  readonly drainMs: number;
}

/** Passes the first `limit` characters on, then says once that the rest is dropped. */
export function boundedForward(
  limit: number,
  forward: (text: string) => unknown,
): (text: string) => void {
  let left = limit;
  let isCut = false;
  return (text) => {
    if (left > 0) forward(text.slice(0, left));
    left -= text.length;
    if (left >= 0 || isCut) return;
    isCut = true;
    forward("\n[agboss mcp-cli: the rest of this call's output is dropped]\n");
  };
}

/** The command's output, when the process ended with one. */
function outputOf(
  end: ChildEnd,
  file: string,
  { timeoutMs, maxOutput }: FreshLimits,
  signal: AbortSignal,
): string {
  signal.throwIfAborted();
  if (end.timedOut)
    throw new CallFailure(
      "mcp-cli.timeout",
      `the call did not end within ${String(timeoutMs)} ms and was stopped, with everything it started`,
    );
  if (!existsSync(file))
    throw new CallFailure(
      "mcp-cli.no-envelope",
      `the command's process ${endOf(end)} and wrote no envelope; its output is on the server's stderr`,
    );
  const { size } = statSync(file);
  if (size > maxOutput)
    throw new CallFailure(
      "mcp-cli.output-too-large",
      `the envelope is ${String(size)} bytes, over the ${String(maxOutput)} a call may return: ask for less`,
    );
  return readFileSync(file, "utf8");
}

/** `runCli` in a fresh process: the command line, where it reads and writes, and what cancels it. */
export function freshRunOf(
  limits: FreshLimits,
  entry = moduleEntryOf(new URL("./call-child.js", import.meta.url)),
) {
  return async (argv: readonly string[], io: CliIo, signal: AbortSignal): Promise<number> => {
    const place: CallPlace = { isRemote: limits.isRemote, remote: io.remote ?? null };
    if (!isPlaced(place)) throw new CallFailure(REMOTE_MISSING.code, REMOTE_MISSING.message);
    const dir = mkdtempSync(join(tmpdir(), "agboss-mcp-"));
    let end: ChildEnd | undefined;
    try {
      const file = join(dir, "envelope.json");
      end = await runChild({
        argv: [...entry, file],
        message: {
          argv,
          graceMs: limits.graceMs,
          readOnly: limits.readOnly,
          ...place,
        } satisfies CallRequest,
        cwd: io.cwd,
        env: io.env,
        timeoutMs: limits.timeoutMs,
        forward: boundedForward(limits.maxOutput, io.stderr.write.bind(io.stderr)),
        signal,
        graceMs: limits.graceMs,
        drainMs: limits.drainMs,
      });
      io.stdout.write(outputOf(end, file, limits, signal));
      return 0;
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (end !== undefined) rethrowStop(end);
      // the server is ending by that signal: a call that waited for this one's place must not start
      if (end?.stoppedBy !== undefined) await new Promise(() => undefined);
    }
  };
}
