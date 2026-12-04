import { readFileSync } from "node:fs";
import { URL } from "node:url";

/**
 * The mutation shards of the CLI (#1048, #1485, #1467): each is the code of one claim the CLI makes, its `mutate`
 * list and the vitest config of the tests that kill its mutants, as `packages/agboss/stryker.config.mjs` has them for
 * the core. Kept apart from `stryker.config.mjs` so that the readers of the shards (`scripts/mutation-shards.mjs`,
 * `tests/docs/mutation-shard-coverage.test.ts`) read them without preparing a sandbox. A shard's name in CI and in
 * `scripts/stryker-timeouts-ms.mjs` is `cli-<name>`; `MUTATION_SHARD` takes either. A file of `src/` in no shard is
 * named, with its reason, in `tests/docs/non-sharded-src.ts`.
 */

/** A top-level function of `file` as a Stryker range: from its first line to the `}` at column 0. */
function functionOf(file, firstLine) {
  const lines = readFileSync(new URL(file, import.meta.url), "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith(firstLine));
  const end = start + lines.slice(start).findIndex((line) => line === "}");
  if (start < 0 || end < start) throw new Error(`${file}: ${firstLine} not found`);
  return `${file}:${String(start + 1)}-${String(end + 1)}`;
}

export const SHARDS = {
  // `agboss run`'s stream path (#1048): the stream listener that prints, the text it keeps (a retracted step is gone),
  // the answer printed from the result when the kept text is not it, and the resumed runs that stream to the same
  // terminal (#1123)
  stream: {
    configFile: "vitest.mutation-stream.config.ts",
    mutate: [
      "src/cli/kept-text.ts",
      functionOf("src/cli/approve.ts", "export function unstreamedAnswer("),
      functionOf("src/cli.ts", "function streamTo("),
    ],
  },
  // #1485: what decides that an `@agboss/*` package is the framework's own build — the lockfile readers, the claims a
  // statement must make, the Sigstore glue, the stage and its signed exceptions. A claim that is not checked is a
  // compromised package that passes the gate. `network-ports.ts` only declares the two ports the stage's network
  // calls go through and is reviewed in `tests/docs/non-sharded-src.ts`
  "supply-chain": {
    configFile: "vitest.mutation-supply-chain.config.ts",
    mutate: ["src/supply-chain/*.ts", "!src/supply-chain/network-ports.ts"],
  },
  // #1467, ADR-0038: the static source digest of cases, suites and judges — the analyzer that holds an approval to its
  // source with none of the pull request's code run — and the closure walk it stands on: a mutant no test kills is a
  // way to change what a case does and keep its digest
  "source-digest": {
    configFile: "vitest.mutation-source-digest.config.ts",
    mutate: [
      "src/eval/source-digest/*.ts",
      "src/analysis/{ambient,closure-barrels,closure-entry,closure-imports,closure-types,module-graph,normalize-types,source-digest,source-project,components}.ts",
      "src/analysis/closure.ts",
      "src/analysis/closure-guards.ts",
      "src/analysis/closure-reflect.ts",
      "src/analysis/closure-text.ts",
      "src/analysis/closure-walk.ts",
      "src/analysis/closure-whole.ts",
      "src/analysis/resolution.ts",
      // the memo of a node's normalized text, the one part of the normalizer this shard added
      functionOf("src/analysis/normalize.ts", "const NORMALIZED = new WeakMap"),
    ],
  },
};
