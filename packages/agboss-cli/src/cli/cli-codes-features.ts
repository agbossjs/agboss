import type { CliCode } from "./cli-codes.js";

/** The codes of the decision feature sets (#1703): `agboss check`'s finding and `agboss features diff`'s failures. */
export const FEATURE_CODES: readonly CliCode[] = [
  {
    code: "feature-set.not-literal",
    kind: "language",
    means:
      "a defineFeatures call is not literal data: it reads the environment, does IO or computes a text at import, so its feature versions (and the source digest of the components that ask it) would not be stable",
    fix: 'write the group, tags, instructions, criteria and levels as literals in defineFeatures({ features: { id: Decision.boolean("…") } })',
  },
  {
    code: "feature-set.not-declared",
    kind: "language",
    means:
      "a decide({ features }) asks a feature set that the workflow reaching it does not list in @Workflow({ features }): the run would refuse it ([feature-set.not-declared], before any request). Every workflow, a child too, declares its own sets; a parent's list is not inherited",
    fix: "add the set to @Workflow({ features: [set] }) of every workflow that reaches the component asking it",
  },
  {
    code: "features.unknown-ref",
    kind: "usage",
    means:
      "agboss features diff was given a ref that is no commit, branch or tag of this repository",
    fix: "name a ref git knows (git rev-parse --verify <ref>), e.g. origin/main or a release tag",
  },
];
