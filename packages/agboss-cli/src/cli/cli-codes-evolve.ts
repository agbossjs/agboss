import type { CliCode } from "./cli-codes.js";

const usage = (code: string, means: string, fix: string): CliCode => ({
  code,
  kind: "usage",
  means,
  fix,
});

/** The failures of `agboss eval diff` and `eval migrate-cases` (#1031), and `eval shadow-replay`'s own (#1477). */
export const EVOLVE_CODES: readonly CliCode[] = [
  usage(
    "eval.snapshot-invalid",
    "a file given to agboss eval diff as a build's snapshot holds no resume snapshot this version reads",
    "agboss describe --json, or agboss snapshots export --json",
  ),
  usage(
    "eval.migration-invalid",
    "agboss eval migrate-cases refused: a dataset that cannot be read as data, a transform that failed or returned no case, or a name left twice",
    "fix the dataset or the transform; nothing was written",
  ),
  usage(
    "eval.migration-touched-approvals",
    "the transform of agboss eval migrate-cases changed the ledger, the registry or gates.yaml: they are put back",
    "a transform rewrites cases only; a person signs approvals",
  ),
  {
    code: "eval.network-blocked",
    kind: "eval-blocked",
    means:
      "agboss eval shadow-replay: the candidate reached the network or a frozen boundary while it was built, before any replay; nothing was replayed",
    fix: "keep the component that calls out at start (an onStart, a provider's own client) from doing so in the candidate's profile",
  },
];
