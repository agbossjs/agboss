import { spawn } from "node:child_process";
import { relative } from "node:path";
import { applicationPathOf } from "./cli/application-path.js";
import { flagOption, textOption, type CommandContext, type CommandHandler } from "./cli/context.js";
import { startedInspector } from "./live/inspector-start.js";
import { checkCommandOf, watchedFolderOf, type PassOptions } from "./cli/dev.js";
import type { CommandLine } from "./cli/studio.js";
import { stopSignal } from "./cli/stop-signal.js";
import { assertServerTty } from "./cli/tty-guard.js";
import { watchSources } from "./cli/watch.js";

/** Quiet time after the last change before a pass (an editor's save writes several files). */
const DEBOUNCE_MS = 200;

/** One pass in a child process, its output as this command's; resolves when it exits. */
function runChild(context: CommandContext, line: CommandLine): Promise<void> {
  const child = spawn(line.command, line.args, {
    cwd: context.io.cwd,
    env: context.io.env,
    stdio: ["ignore", context.json ? 2 : 1, 2],
  });
  return new Promise<void>((resolve) => {
    child.once("error", (error) => {
      context.warn(`agboss dev: the check did not start: ${error.message}`);
      resolve();
    });
    child.once("exit", () => {
      resolve();
    });
  });
}

/**
 * `agboss dev [--profile <list>] [--application <path>]` (#268 AC6) — watch mode: the types
 * regenerated and the assembly problems printed on every change of the application's sources,
 * until Ctrl+C.
 */
export const handle: CommandHandler = async (context) => {
  assertServerTty(context, "dev");
  const path = applicationPathOf(context);
  const folder = watchedFolderOf(path.file);
  const pass: PassOptions = {
    file: path.file,
    profile: textOption(context.values, "profile"),
  };
  const line = checkCommandOf({ execArgv: process.execArgv, script: process.argv[1] ?? "" }, pass);
  const watched = relative(context.io.cwd, folder) || ".";
  context.say(`dev: watching ${watched} — Ctrl+C to stop`);
  const { signal, release } = stopSignal();
  // opt-in: `agboss dev` opens no port unless `--inspect` is given (#1613)
  const inspector = flagOption(context.values, "inspect")
    ? await startedInspector(context, "dev")
    : undefined;
  try {
    await watchSources({
      folder,
      debounce: DEBOUNCE_MS,
      signal,
      pass: async (changed) => {
        if (changed.length > 0) context.say(`dev: changed ${changed.join(", ")}`);
        await runChild(context, line);
      },
    });
  } finally {
    release();
    await inspector?.close();
  }
  return { result: { application: path.shown, watched, inspector: inspector?.port ?? null } };
};
