import type { CliCode } from "./cli-codes.js";

const usage = (code: string, means: string, fix: string): CliCode => ({
  code,
  kind: "usage",
  means,
  fix,
});

/** The usage failures of `agboss eval diff` and `eval migrate-cases` (#1031). */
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
];
