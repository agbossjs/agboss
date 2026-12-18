import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, EPHEMERAL, HEADLESS, PROFILE_OPTIONS, text } from "./options.js";

/** The execution roles `agboss dev --role` takes: `ExecutionRole`'s values (#1614). */
const ROLES = ["all", "ingress", "api", "worker"] as const;

/** `agboss dev` (#268 AC6; #1614: `--role`). */
export const DEV_COMMAND: CommandSpec = {
  category: "Language & Verification",
  summary: "watch mode: the types regenerated and the problems printed on every change",
  description:
    "Runs the language check (agboss check) in a loop: after every change to the project's files it regenerates .agboss/types.d.ts and prints the problems. With --role it also runs an instance of the application with that execution role (all, ingress, api or worker) on the project's stores (.agboss/cli.sqlite for default in-memory applications, unless --ephemeral): agboss dev --role worker claims and runs what agboss run queued with its enqueue option, and calls the application's models and spends. Requires a terminal unless --headless is given. Stops on SIGINT.",
  usage:
    "agboss dev [--role <all|ingress|api|worker>] [--ephemeral] [--headless] [--profile <list>] [--application <path>]",
  options: [
    APPLICATION,
    HEADLESS,
    EPHEMERAL,
    text(
      "role",
      "<all|ingress|api|worker>",
      "also run an instance of the application with this execution role",
      {
        choices: ROLES,
      },
    ),
    ...PROFILE_OPTIONS,
  ],
  examples: [
    { command: "agboss dev --application src/desk.application.ts" },
    {
      command: "agboss dev --role worker --headless",
      description: "run the worker that claims the roots agboss run --enqueue queued",
    },
  ],
  layer: "language",
  cost: "llm",
  network: "online",
  mutates: "writes-repo",
  interactive: "tty-optional",
  exitCodes: [EXIT.ok, EXIT.usage],
  seeAlso: ["agboss check", "agboss studio"],
};
