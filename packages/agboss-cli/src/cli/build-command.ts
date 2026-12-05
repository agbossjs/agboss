import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, flag, PROFILE, text } from "./options.js";

/** `agboss build` (#1461, ADR-0042): the build manifest. */
export const BUILD_COMMAND: CommandSpec = {
  category: "Trust & Governance",
  summary:
    "the build manifest: agboss.manifest.json in the output directory — source, files, per-profile configuration, models and prompts (unsigned: the gate attests it)",
  description:
    "Runs build.command of gates.yaml (unless --no-command), then writes agboss.manifest.json beside the build output: the source, the files, the configuration hash of every profile, the models and the prompts. The manifest is not signed; agboss gate run attests it on a protected ref or a release.",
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
  examples: [
    { command: "agboss build --json" },
    {
      command: "agboss build --out dist --no-command",
      description: "the manifest of a build already made",
    },
  ],
  layer: "project-gate",
  cost: "free",
  network: "offline",
  mutates: "writes-repo",
  interactive: "headless",
  exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.gate],
  seeAlso: ["agboss gate run <trigger>", "agboss check"],
};
