import type { CliCode } from "./cli-codes.js";

/** The codes of the `eval` stage of `gate run` (#1464, #864, decision 127) that no other command ends with. */
export const GATE_EVAL_CODES: readonly CliCode[] = [
  {
    code: "eval.holdout-unavailable",
    kind: "eval-blocked",
    means:
      "a gate asks for the hidden holdout set (holdout: true, holdoutMaxAge) and it cannot be reached here: not a release or a schedule on a protected ref, no holdout store or key, the month's query budget spent, or a reference that does not verify",
    fix: "run the gate on a release or a schedule of a protected ref with the holdout store configured (#1468)",
  },
  {
    code: "eval.cache-tracked-in-git",
    kind: "gate",
    means:
      "git tracks a file of .agboss/eval-cache/: the cache is derived from one machine's runs and is never committed",
    fix: "git rm --cached -r .agboss/eval-cache, and add .agboss/ to .gitignore",
  },
  {
    code: "gate.cache-attest-link",
    kind: "gate",
    means:
      "cache-attestation.json is a link: the eval cache is not attested, and the gate never writes through a link",
    fix: "remove the link; the protected gate writes the attestation again",
  },
];
