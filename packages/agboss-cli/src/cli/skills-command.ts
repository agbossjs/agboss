import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";

/** `agboss skills sync | status` (#999): the project's skills, written or only read. */
export const SKILLS_COMMAND: CommandSpec = {
  category: "Scaffolding",
  summary:
    "the project's skills (.agents/skills/<name>/): synced from the installed @agboss/core (sync) or read (status)",
  description:
    'The skills of the @agboss/core the project resolves, one committed copy in .agents/skills/<name>/ that every coding agent reads, and a local link .claude/skills/<name>. Works only inside an AGBoss project (the package.json has an "agboss" field): elsewhere exit 2, usage.not-in-project.',
  usage: "agboss skills <sync|status> [--json]",
  positionals: "sync | status",
  options: [],
  subcommands: {
    sync: {
      category: "Scaffolding",
      summary:
        "make .agents/skills/<name>/ equal to every skill of the installed @agboss/core, keeping a newer compatible revision and the project's own files",
      description:
        "Writes .agents/skills/<name>/ for every skill of the bundle and checks the link .claude/skills/<name>. A version change replaces a folder, a missing or edited file at the same version is repaired, an old or unreadable manifest is rewritten. Never an error: every problem is a warning.",
      usage: "agboss skills sync [--json]",
      options: [],
      examples: [{ command: "agboss skills sync --json" }],
      layer: "scaffold",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage],
      seeAlso: ["agboss skills status", "agboss check --sync-only"],
    },
    status: {
      category: "Scaffolding",
      summary:
        "the versions of the CLI, @agboss/core and each skill on disk, and what a sync would do (writes nothing)",
      description:
        "Reads the skills folders and says for each: current, missing (installed), out of date (updated), damaged (repaired), kept (a newer revision), or needs-sync (an old or unreadable manifest). Prints [skills.cli-version-mismatch] when the CLI and the core are not the same release.",
      usage: "agboss skills status [--json]",
      options: [],
      examples: [{ command: "agboss skills status --json" }],
      layer: "scaffold",
      cost: "free",
      network: "offline",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage],
      seeAlso: ["agboss skills sync"],
    },
  },
};
