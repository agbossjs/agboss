/** `agboss hub show` (#401): one command of subcommands, each its own schema. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { HEADLESS, text } from "./options.js";

export const HUB_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  summary:
    "the agent mesh of many applications from their files — describe snapshots, eval runs, exported executions (show), served locally (ui)",
  description:
    "Reads files only: describe --json snapshots, eval run artifacts and exported executions, each by its marker, into one mesh of the applications and the calls between them. Nothing runs and no application is loaded.",
  usage: "agboss hub <show|ui> [options]",
  positionals: "show | ui",
  options: [],
  subcommands: {
    show: {
      category: "Runtime & Operations",
      summary:
        "read snapshots, eval runs and exported executions from files and folders: the mesh, and with --html one self-contained page — nothing runs",
      description:
        "The mesh of the files and folders given: the applications, the calls between them, each one's health and the contract problems the compatibility layer would report. With --html the same as one self-contained page.",
      usage: "agboss hub show <path…> [--html <file>]",
      positionals: "<path…>",
      options: [
        text("html", "<file>", "write the mesh as one self-contained HTML page to this file"),
      ],
      examples: [
        { command: "agboss hub show snapshots/ exports/ --json" },
        { command: "agboss hub show snapshots/ --html mesh.html" },
      ],
      layer: "operations",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage],
      seeAlso: ["agboss describe", "agboss hub ui <path…>"],
    },
    ui: {
      category: "Runtime & Operations",
      summary:
        "the same files served on 127.0.0.1 behind a token: the mesh, a search of the kept executions, a JSON API — read-only, nothing runs",
      description:
        "Serves the mesh of the files given on 127.0.0.1 behind a token printed at start. Read-only; requires a terminal unless --headless is given; stops on SIGINT.",
      usage: "agboss hub ui <path…> [--port N] [--headless]",
      positionals: "<path…>",
      options: [
        text("port", "N", "the port on 127.0.0.1; 0 for a free one", { default: "4318" }),
        HEADLESS,
      ],
      examples: [{ command: "agboss hub ui snapshots/ exports/ --port 4318" }],
      layer: "operations",
      cost: "free",
      network: "offline",
      mutates: "read-only",
      interactive: "tty-optional",
      exitCodes: [EXIT.ok, EXIT.usage],
      seeAlso: ["agboss hub show <path…>"],
    },
  },
};
