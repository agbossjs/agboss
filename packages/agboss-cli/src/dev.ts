import { spawn } from "node:child_process";
import { relative } from "node:path";
import { applicationPathOf } from "./cli/application-path.js";
import { flagOption, textOption, type CommandContext, type CommandHandler } from "./cli/context.js";
import { roleOption } from "./cli/execution-role-option.js";
import { startedInstance } from "./cli/dev-instance.js";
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

/** What runs beside the watch: the instance of the role asked for (#1614) and, opt-in, the inspector (#1613). */
async function startedBeside(context: CommandContext, role: ReturnType<typeof roleOption>) {
  const instance = role === undefined ? undefined : await startedInstance(context, role);
  if (role !== undefined) context.say(`dev: running an instance with the role ${role}`);
  // opt-in: `agboss dev` opens no port unless `--inspect` is given
  const inspector = flagOption(context.values, "inspect")
    ? await startedInspector(context, "dev")
    : undefined;
  return { instance, inspector };
}

/**
 * `agboss dev [--role <role>] [--profile <list>] [--application <path>]` (#268 AC6) — watch mode: the types
 * regenerated and the assembly problems printed on every change of the application's sources,
 * until Ctrl+C. With `--role` (#1614) an instance of the application with that execution role runs beside
 * it, on the project's stores: `--role worker` claims and runs what `agboss run --enqueue` queued.
 */
export const handle: CommandHandler = async (context) => {
  assertServerTty(context, "dev");
  const role = roleOption(context);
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
  const { instance, inspector } = await startedBeside(context, role);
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
    await instance?.close();
    await inspector?.close();
  }
  return {
    result: {
      application: path.shown,
      watched,
      ...(role === undefined ? {} : { role }),
      inspector: inspector?.port ?? null,
    },
  };
};
