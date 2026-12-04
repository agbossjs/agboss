import type { CommandSpec } from "./options.js";

/** `agboss skills sync | status` (#999): the project's skills, written or only read. */
export const SKILLS_COMMAND: CommandSpec = {
  summary:
    "the project's skills (.agents/skills/<name>/): synced from the installed @agboss/core (sync) or read (status)",
  usage: "agboss skills <sync|status> [--json]",
  positionals: "sync | status",
  options: [],
  subcommands: {
    sync: {
      summary:
        "make .agents/skills/<name>/ equal to every skill of the installed @agboss/core, keeping a newer compatible revision and the project's own files",
      usage: "agboss skills sync [--json]",
      options: [],
    },
    status: {
      summary:
        "the versions of the CLI, @agboss/core and each skill on disk, and what a sync would do (writes nothing)",
      usage: "agboss skills status [--json]",
      options: [],
    },
  },
};
