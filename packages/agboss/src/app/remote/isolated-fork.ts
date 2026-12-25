import { fork } from "node:child_process";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { killRestOf, OWN_GROUP, signalGroup } from "../../infrastructure/process-group.js";
import type { ForkHandle, ForkLauncher, ForkListener, ForkSpec } from "./fork-handle.js";

/**
 * The process of an isolated worker (#1286b): the launcher the supervisor uses in production, and
 * the spec the process reads from its environment. The process is `isolated-fork-main.js` (or its
 * source under a TypeScript loader, whatever extension this module has) next to this one, started
 * with Node's `fork` — an IPC channel to its supervisor, which also tells it when the supervisor is
 * gone (the fork closes then, never lingers).
 */

/** The variable carrying the spec of the fork; removed from the fork's environment once read. */
export const FORK_ENV = "AGBOSS_ISOLATED_WORKER";

const Spec = z.object({
  entry: z.string().min(1),
  tenantId: z.string().min(1),
  executionId: z.string().min(1),
  profile: z.union([z.string(), z.array(z.string())]).optional(),
  databasePath: z.string().min(1).optional(),
  manifestPath: z.string().min(1).nullable().optional(),
});

/** The JSON of the variable. `JSON.parse` quotes its text in the error, and the text holds paths. */
function parsedOf(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${FORK_ENV} is not readable JSON`);
  }
}

/** The spec of the fork a process was started for; `undefined` when it was started for none. */
export function forkSpecOf(env: NodeJS.ProcessEnv): ForkSpec | undefined {
  const raw = env[FORK_ENV];
  if (raw === undefined) return undefined;
  return Spec.parse(parsedOf(raw));
}

/** The fork's main module, next to this one. */
export function forkMainPath(): string {
  const here = fileURLToPath(import.meta.url);
  return join(dirname(here), `isolated-fork-main${extname(here)}`);
}

/** What the process tells its supervisor (`ForkListener`). */
const Told = z.union([
  z.object({ isWaiting: z.boolean(), wait: z.number() }),
  z.object({ claimedAs: z.string() }),
  z.object({ hasEnded: z.literal(true) }),
  z.object({ isAnswer: z.literal(true) }),
]);
type Told = z.infer<typeof Told>;

/** The supervisor's one question: does the process still work? */
const QUESTION = "agboss.isolated-worker.ask";

function tell(told: Told, listener: ForkListener): void {
  if ("isWaiting" in told) listener.onWaiting(told.isWaiting, told.wait);
  else if ("claimedAs" in told) listener.onClaimed(told.claimedAs);
  else if ("hasEnded" in told) listener.onEnded();
  else listener.onAnswer();
}

/** Tells the supervisor of this process something; nothing once the supervisor is gone. */
export function tellSupervisor(told: Told): void {
  if (process.connected) process.send?.(told, undefined, undefined, () => undefined);
}

/** The supervisor's word that this process has its step slot again (`ForkHandle.grant`). */
const Granted = z.object({ grantedWait: z.number() });

/** Answers the supervisor's questions, as long as this process works, and hears of its slot. The listener alone does not keep the process alive. */
export function answerSupervisor(granted: (wait: number) => void): void {
  process.on("message", (message) => {
    if (message === QUESTION) tellSupervisor({ isAnswer: true });
    const told = Granted.safeParse(message);
    if (told.success) granted(told.data.grantedWait);
  });
}

/** Starts the process of an isolated child: a Node child process of the supervisor, with its stdio. */
export const launchFork: ForkLauncher = (spec, listener): ForkHandle => {
  const child = fork(forkMainPath(), [], {
    ...OWN_GROUP,
    env: { ...process.env, [FORK_ENV]: JSON.stringify(spec) },
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  });
  // a message of the application's own code is none of these
  child.on("message", (message) => {
    const told = Told.safeParse(message);
    if (told.success) tell(told.data, listener);
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      resolve();
    });
    // a process that could not start never exits: it is gone all the same
    child.once("error", () => {
      resolve();
    });
  });
  return {
    exited,
    terminate: () => {
      child.kill("SIGTERM");
    },
    terminateGroup: () => {
      // what it started may outlive it: a member of its group that ignores SIGTERM
      child.once("exit", () => {
        killRestOf(child);
      });
      signalGroup(child, "SIGTERM");
    },
    kill: () => {
      signalGroup(child, "SIGKILL");
    },
    grant: (grantedWait) => {
      if (child.connected) child.send({ grantedWait }, () => undefined);
    },
    ask: () => {
      if (child.connected) child.send(QUESTION, () => undefined);
    },
  };
};
