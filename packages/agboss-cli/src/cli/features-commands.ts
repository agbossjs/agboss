/** `agboss features diff <ref>` (#1703): the decision features a tree defines, against those at a git ref. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";

export const FEATURES_COMMAND: CommandSpec = {
  category: "Language & Verification",
  summary:
    "the decision features of the project (defineFeatures sets): what changed against a git ref (diff)",
  description:
    "A decision feature set is a catalog of typed questions asked of one input in one call; each feature has its own version, a hash of its id, kind, instructions and criteria. diff reads every defineFeatures call of the working tree and of the ref as data (nothing is loaded or run, no model is called) and lists the features added, removed and changed; a renamed id is one removed and one added, and a changed group or tag is no change.",
  usage: "agboss features diff <ref> [--json]",
  positionals: "diff",
  options: [],
  subcommands: {
    diff: {
      category: "Language & Verification",
      summary:
        "the features added, removed and changed in the working tree against a git ref, each with its file; the same as JSON with --json",
      usage: "agboss features diff <ref> [--json]",
      positionals: "<ref>",
      options: [],
      description:
        "Compares the version (content hash) of every feature the working tree defines with the one the git ref (a branch, a tag or a commit) defines. A feature changed in its instructions or criteria is changed; one moved to another group or given other tags is not. A set whose arguments are not literal data (an environment read, a computed text) is [feature-set.not-literal], exit 3. A ref git does not know is features.unknown-ref, exit 2. It writes nothing.",
      examples: [
        { command: "agboss features diff origin/main" },
        {
          command: "agboss features diff v0.1.3 --json",
          description: "the added, removed and changed ids, for a release note or a gate",
        },
      ],
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [
        EXIT.ok,
        EXIT.usage,
        {
          code: 3,
          meaning:
            "language: a feature set is not literal data (feature-set.not-literal), or an id is defined twice",
        },
      ],
      seeAlso: ["agboss check", "agboss describe"],
    },
  },
};
