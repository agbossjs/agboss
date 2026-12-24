import { type AnyTenantApp, type Class, type ExecutionOutput } from "@agboss/core";
import {
  builtApplicationOf,
  executeWithoutInputCheck,
  type ApplicationStart,
} from "@agboss/core/internal";
import { createInterface } from "node:readline";
import { styleText } from "node:util";
import {
  memoryLine,
  outputText,
  summaryLine,
  threadLine,
  untilDone,
  type Ask,
} from "./cli/approve.js";
import { askWith } from "./cli/ask.js";
import { loadChosenStart } from "./cli/cli-application.js";
import { cliStateOf, type CliState } from "./cli/cli-sqlite.js";
import { textOption, type CommandContext, type CommandHandler } from "./cli/context.js";
import { costSummary, costTotal, costTrace } from "./cli/finops.js";
import { onInterruptKey } from "./cli/keys.js";
import { askMessage } from "./cli/multiline.js";
import { runContextOf, type RunExecutionContextOptions } from "./cli/run-context.js";
import { withSpinner, type SpinnerOutput } from "./cli/spinner.js";
import { textStartOrFail } from "./cli/text-start.js";
import { assertChatTty } from "./cli/tty-guard.js";

/** One chat session: the app, how it asks, and the conversation it continues. */
interface Session {
  readonly app: AnyTenantApp;
  readonly start: ApplicationStart;
  readonly runCtx: RunExecutionContextOptions;
  readonly ask: Ask;
  readonly say: (text: string) => void;
  readonly out: SpinnerOutput;
  thread: string | undefined;
  interrupted: boolean;
}

/** A turn: loader, and Esc / Ctrl+C abort it through its signal. */
function busyOf(session: Session) {
  return async <T>(work: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    const stopKeys = onInterruptKey(process.stdin, () => {
      session.interrupted = true;
      controller.abort();
    });
    try {
      return await withSpinner(session.out, "thinking · esc to interrupt", () =>
        work(controller.signal),
      );
    } finally {
      stopKeys();
    }
  };
}

function showResult(session: Session, result: ExecutionOutput): void {
  const { say } = session;
  say(`${styleText("cyan", "agent ›")} ${outputText(result)}`);
  say(styleText("dim", `  ${threadLine(result)}`));
  say(styleText("dim", `  ${summaryLine(result)}`));
  const memory = memoryLine(result);
  if (memory !== undefined) say(styleText("dim", `  ${memory}`));
  say(styleText("dim", `  ${costSummary(result.spend)}`));
  costTrace(result.spend).forEach((line) => {
    say(styleText("dim", `    ${line}`));
  });
  say(styleText("bold", `  ${costTotal(result.spend)}`));
}

async function turn(session: Session, line: string): Promise<void> {
  const busy = busyOf(session);
  try {
    const thread = session.thread === undefined ? {} : { threadId: session.thread };
    const { ownerId, tenant, execution } = session.runCtx;
    session.interrupted = false;
    const first = await busy((signal) =>
      executeWithoutInputCheck(
        session.app,
        session.start.component,
        { text: line },
        {
          ...thread,
          ...(ownerId === undefined ? {} : { ownerId }),
          ...(tenant === undefined ? {} : { tenant }),
          ...(execution === undefined ? {} : { execution }),
          signal,
        },
      ),
    );
    const result = await untilDone(first, session.app, session.ask, busy, undefined, ownerId);
    session.thread = result.threadId;
    showResult(session, result);
  } catch (error) {
    if (session.interrupted) session.say(styleText("yellow", "interrupted"));
    else
      session.say(
        styleText("red", `error › ${error instanceof Error ? error.message : String(error)}`),
      );
  }
}

async function converse(session: Session): Promise<void> {
  for (;;) {
    const line = (
      await askMessage(session.ask, styleText("bold", "you › "), styleText("dim", "  … "))
    )?.trim();
    if (line === undefined || line === "/exit") return;
    if (line === "") continue;
    if (line === "/new") {
      session.thread = undefined;
      session.say(styleText("dim", "— new conversation —"));
      continue;
    }
    await turn(session, line);
  }
}

/** The app of the application (its instance for this session). */
async function appOf(
  context: CommandContext,
  application: Class,
  state: CliState | undefined,
): Promise<AnyTenantApp> {
  const built = await builtApplicationOf(
    application,
    {
      profile: textOption(context.values, "profile"),
      processEnv: context.io.env,
    },
    {
      registersBuild: true,
      ...(state === undefined
        ? {}
        : { cliSqlitePath: state.path, cliSqlitePrepare: state.prepare }),
    },
  );
  state?.verify();
  return built.app;
}

/** `agboss chat [--start <name>] [--thread <id>] [--tenant <id|json>] [--execution <json>] [--owner <ownerId>] [--ephemeral] [--profile <p>]`. */
export const handle: CommandHandler = async (context) => {
  assertChatTty(context);
  const runCtx = runContextOf(context);
  const state = cliStateOf(context);
  try {
    const chosen = await loadChosenStart(context);
    const start = textStartOrFail(chosen.start);
    const app = await appOf(context, chosen.application, state);
    const out = context.io.stdout;
    const rl = createInterface({ input: process.stdin, terminal: false });
    const say = (text: string): void => {
      out.write(`${text}\n`);
    };
    const session: Session = {
      app,
      start,
      runCtx,
      ask: askWith(rl, (text) => out.write(text)),
      say,
      out,
      thread: textOption(context.values, "thread"),
      interrupted: false,
    };
    app.models.forEach((line) => {
      say(styleText("dim", `model ${line}`));
    });
    const profile = textOption(context.values, "profile");
    say(
      styleText(
        "dim",
        `Chat with "${start.workflow}" of "${app.name}" through ${start.name}${profile === undefined ? "" : ` (profile ${profile})`} ${app.version}. /new — new conversation, /exit — quit, \\ + Enter — new line, Esc — interrupt.`,
      ),
    );
    try {
      await converse(session);
    } finally {
      rl.close();
      await app.close();
    }
    state?.verify();
    return { result: { thread: session.thread ?? null }, warnings: app.warnings };
  } finally {
    state?.release();
  }
};
