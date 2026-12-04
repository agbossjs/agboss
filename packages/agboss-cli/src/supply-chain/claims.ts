import { Buffer } from "node:buffer";
import type { FrameworkOrigin } from "./framework-provenance.js";
import type { CertificateFacts } from "./sigstore-verify.js";

/**
 * What a verified bundle must say for the package it is offered for (#1485): the signature proved who signed
 * the statement, this proves the statement is about this package at this version and these bytes, built by this
 * repository's release workflow. A bundle that is genuine but for another package, another version, other bytes
 * or another repository is a replay: it verifies and it is refused here. Names, versions and codes only.
 */

/** Why the certificate does not vouch for a release build of this repository; undefined when it does. */
function certificateProblem(
  facts: CertificateFacts,
  origin: FrameworkOrigin,
  ref: string,
  commit: string,
): string | undefined {
  if (facts.runner !== "github-hosted")
    return "the certificate does not say the package was built on a GitHub-hosted runner";
  if (!RELEASE_EVENTS.has(facts.trigger))
    return "the certificate does not say a push, a release or a dispatch started the build";
  if (facts.repository !== origin.repository)
    return "the certificate names another source repository";
  if (facts.ref !== ref || !origin.ref.test(facts.ref))
    return "the certificate does not name the release tag the statement does";
  return facts.digest === commit
    ? undefined
    : "the certificate names another commit than the statement";
}

/** The package a bundle is offered for. */
export interface Claimed {
  readonly name: string;
  readonly version: string;
  /** The `sha512-…` integrity the lockfile pins. */
  readonly integrity: string;
  readonly origin: FrameworkOrigin;
}

/** What the claims give when they hold. */
export interface ProvenClaims {
  readonly commitHash: string;
}

const STATEMENT = "https://in-toto.io/Statement/v1";
const SLSA = "https://slsa.dev/provenance/v1";
const RELEASE_EVENTS: ReadonlySet<string | undefined> = new Set([
  "push",
  "release",
  "workflow_dispatch",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const at = (value: unknown, ...path: readonly string[]): unknown =>
  path.reduce<unknown>((one, key) => (isRecord(one) ? one[key] : undefined), value);

/** The purl npm gives a package as the subject of its provenance: `pkg:npm/%40agboss/core@0.1.1`. */
export const subjectNameOf = (name: string, version: string): string =>
  `pkg:npm/${name.replace("@", "%40")}@${version}`;

/** The lowercase hex of the digest of an `sha512-<base64>` integrity. */
export const hexOfIntegrity = (integrity: string): string =>
  Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");

/** Why the statement is not about the claimed package; undefined when it is. */
function subjectProblem(statement: unknown, claimed: Claimed): string | undefined {
  const subjects = at(statement, "subject");
  if (!Array.isArray(subjects) || subjects.length !== 1)
    return "the statement does not have exactly one subject";
  const [subject] = subjects as unknown[];
  if (at(subject, "name") !== subjectNameOf(claimed.name, claimed.version))
    return "the statement is about another package or another version";
  if (at(subject, "digest", "sha512") !== hexOfIntegrity(claimed.integrity))
    return "the statement is about other bytes than the lockfile pins";
  return undefined;
}

/** Why the build is not the claimed repository's release workflow; undefined when it is. */
function workflowProblem(
  statement: unknown,
  identity: string,
  origin: FrameworkOrigin,
): string | undefined {
  const workflow = at(statement, "predicate", "buildDefinition", "externalParameters", "workflow");
  const ref = at(workflow, "ref");
  if (typeof ref !== "string" || ref === "") return "the statement names no ref of the workflow";
  if (!origin.ref.test(ref))
    return "the package was not built from a release tag of its repository";
  if (at(workflow, "repository") !== origin.repository)
    return `the package was not built from ${origin.repository}`;
  if (at(workflow, "path") !== origin.workflow)
    return `the package was not built by ${origin.workflow}`;
  // the certificate's identity is what the signature proves; the statement must say the same
  if (identity !== `${origin.repository}/${origin.workflow}@${ref}`)
    return "the signer is not the release workflow the statement names";
  return undefined;
}

/** The commit the build ran on, from the statement's resolved dependency on the repository. */
function commitOf(statement: unknown, origin: FrameworkOrigin): string | undefined {
  const dependencies = at(statement, "predicate", "buildDefinition", "resolvedDependencies");
  if (!Array.isArray(dependencies)) return undefined;
  for (const one of dependencies as unknown[]) {
    const uri = at(one, "uri");
    const commit = at(one, "digest", "gitCommit");
    if (
      typeof uri === "string" &&
      uri.startsWith(`git+${origin.repository}@`) &&
      typeof commit === "string" &&
      /^[0-9a-f]{40}$/u.test(commit)
    )
      return commit;
  }
  return undefined;
}

/** The claims a verified statement makes, checked against the package; a text names the first that fails. */
export function claimsOf(
  statement: unknown,
  identity: string,
  claimed: Claimed,
  certificate: CertificateFacts,
): ProvenClaims | string {
  if (at(statement, "_type") !== STATEMENT || at(statement, "predicateType") !== SLSA)
    return "the statement is not SLSA provenance v1";
  const problem =
    subjectProblem(statement, claimed) ?? workflowProblem(statement, identity, claimed.origin);
  if (problem !== undefined) return problem;
  const commitHash = commitOf(statement, claimed.origin);
  if (commitHash === undefined) return "the statement names no commit of the repository";
  const ref = at(
    statement,
    "predicate",
    "buildDefinition",
    "externalParameters",
    "workflow",
    "ref",
  );
  const uncertified = certificateProblem(certificate, claimed.origin, String(ref), commitHash);
  return uncertified ?? { commitHash };
}
