import { evalSuiteOf, type FoundEvalSuite } from "@agboss/core/internal";
import type { Class } from "@agboss/core";
import { applicationPathOf } from "../cli/application-path.js";
import type { CommandContext } from "../cli/context.js";
import { contextOf } from "./source-context.js";
import { rootOf } from "./surfaces-cli.js";

/**
 * The digest of a suite's target with the closure of its source (#1466), the report's `configHash`: the
 * CLI computes it, the core cannot read sources. A class with no digest (two classes of one name, or one
 * the application's files do not reach) leaves the run with the kind-and-name hash.
 */
export function componentDigestOptionOf(
  root: string,
  applicationFile: string,
  target: Class | undefined,
): { readonly componentDigest?: string } {
  if (target === undefined) return {};
  const digest = contextOf(root, applicationFile).sourceDigestOf?.(target);
  return digest === undefined ? {} : { componentDigest: digest };
}

/** The digests of the project a run reads, by application file and root: `--all` runs many suites on one project. */
const contexts = new Map<string, ReturnType<typeof contextOf>>();

/** The option a run of a suite of one node is given: the digest of its target, from the project the command works on. */
export function nodeDigestOptionOf(
  context: CommandContext,
  found: FoundEvalSuite,
): { readonly componentDigest?: string } {
  const target = evalSuiteOf(found.suite)?.target;
  if (target === undefined) return {};
  const file = applicationPathOf(context).file;
  const root = rootOf(context, file);
  const key = `${root}\0${file}`;
  const known = contexts.get(key) ?? contextOf(root, file);
  contexts.set(key, known);
  const digest = known.sourceDigestOf?.(target);
  return digest === undefined ? {} : { componentDigest: digest };
}
