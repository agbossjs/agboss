import { BUILD_COMMAND } from "./build-command.js";
import { APPLICATION, flag, PROFILE, type CommandSpec } from "./options.js";

/**
 * `agboss check`: the language (#1464), layer 1 of three — what the source alone says. A project
 * cannot switch its rules off or relax them: there is no `--strict`; a warning fails the project
 * where the gate's policy says so (`agboss gate`).
 */
export const CHECK_COMMAND: CommandSpec = {
  summary:
    "the language: assembly, graph rules, profiles, prompts — a pure function of the source, no API key (exit 3)",
  usage:
    "agboss check [--against <snapshot…>] [--sync-only] [--profile <list>] [--application <path>] [--json]",
  positionals: "<snapshot…> (with --against: agboss describe --json files, or folders of them)",
  options: [
    APPLICATION,
    flag(
      "against",
      "also the compatibility layer: the declared contracts against the snapshots of other builds, no store, no network (exit 6)",
    ),
    flag(
      "sync-only",
      "write the project skills and the types, check nothing (the one command that writes the project's files)",
    ),
    PROFILE,
  ],
};

/** The commands that validate or seal the application as it is (#1461 adds `build`). */
export const CHECK_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  check: CHECK_COMMAND,
  build: BUILD_COMMAND,
};
