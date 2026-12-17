import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { agboss, envelope, fixture, type AgbossCall } from "./agboss.js";

/** The headless fixture: an owner's and a delegate's `@ExternalTask`, answered with no model (#998). */
export const HEADLESS_APP = fixture("cli/headless-pause/headless-pause.workflow.ts");

/** One result of `--json`: the envelope's `result`. */
export type Json = Record<string, unknown>;

const folders: string[] = [];

/** A project folder of its own: `.agboss/cli.sqlite` lands there, removed after the test. */
export function projectFolder(prefix = "agboss-1624-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  folders.push(dir);
  return dir;
}

/** Registers the cleanup of the folders `projectFolder` made. */
export function removeFoldersAfterEach(): void {
  afterEach(() => {
    for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
}

/** What `operator` returns: the exit code, the call and the `--json` envelope. */
export interface OperatorCall {
  readonly code: number;
  readonly call: AgbossCall;
  readonly body: Json & { result?: Json; error?: Json };
}

/** `agboss <argv…> --json` in `cwd` on the headless fixture: its code and the envelope. */
export async function operator(cwd: string, argv: readonly string[]): Promise<OperatorCall> {
  const call = await agboss([...argv, "--application", HEADLESS_APP, "--json"], cwd);
  return { code: call.code, call, body: envelope(call) as Json & { result?: Json; error?: Json } };
}

/** Starts the owner's (`owner`) or the delegate's (`delegate`) limit workflow and leaves it paused: its first pending pause. */
export async function pausedRun(
  cwd: string,
  kind: "owner" | "delegate",
  extra: readonly string[] = [],
): Promise<{ readonly pauseId: string; readonly pauseKey: string; readonly thread: string }> {
  const { code, body, call } = await operator(cwd, [
    "run",
    "--start",
    `${kind}-limit-workflow-start`,
    "--input",
    '{"item":"chair"}',
    ...extra,
  ]);
  if (code !== 0) throw new Error(`agboss run failed: ${call.stderr}`);
  const result = body.result as {
    thread: string;
    pending: { pauseId: string; pauseKey: string }[];
  };
  const [first] = result.pending;
  if (first === undefined) throw new Error("the run did not pause");
  return { pauseId: first.pauseId, pauseKey: first.pauseKey, thread: result.thread };
}
