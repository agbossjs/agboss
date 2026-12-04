import { APPLICATION, flag, PROFILE, text, type CommandSpec } from "./options.js";

/** `agboss build` (#1461, ADR-0042): the build manifest. */
export const BUILD_COMMAND: CommandSpec = {
  summary:
    "the build manifest: agboss.manifest.json in the output directory — source, files, per-profile configuration, models and prompts (unsigned: the gate attests it)",
  usage:
    "agboss build [--out <dir>] [--profile <list>] [--no-command] [--project <dir>] [--application <path>] [--json]",
  options: [
    APPLICATION,
    text("out", "<dir>", "the output directory (default: build.outputDirectory of gates.yaml)"),
    text(
      "project",
      "<dir>",
      "the project's root (default: the folder of the application's package.json)",
    ),
    flag("no-command", "do not run build.command of gates.yaml first"),
    PROFILE,
  ],
};
