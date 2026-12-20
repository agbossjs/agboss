/**
 * Where every `@agboss/*` package is built (#1485): the canonical source repository and release workflow of
 * each, built into the CLI and changed by a release of it, never by a project. A package of the scope that is
 * not in this table has no provenance to verify, so it cannot be verified: `gate run` refuses it.
 */

/** The repository and the workflow file a package's release is signed by. */
export interface FrameworkOrigin {
  /** `https://github.com/<owner>/<repo>`, with no trailing slash. */
  readonly repository: string;
  /** The workflow file in that repository, e.g. `.github/workflows/release.yml`. */
  readonly workflow: string;
  /** The refs a release is built from: a version tag of this package, never a branch (a pattern on the whole ref). */
  readonly ref: RegExp;
}

const CORE = "https://github.com/agbossjs/agboss";
const RELEASE = ".github/workflows/release.yml";
const tags = (prefix: string): RegExp =>
  new RegExp(
    `^refs/tags/${prefix}v\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$`,
    // Stryker disable next-line StringLiteral: equivalent: the pattern matches ASCII only, as it does with the unicode flag
    "u",
  );

/** A package of a repository of its own, `agbossjs/<repository>`, released by its `release.yml` from tags `<repository>-v<semver>`. */
const satellite = (repository: string): FrameworkOrigin => ({
  repository: `https://github.com/agbossjs/${repository}`,
  workflow: RELEASE,
  ref: tags(`${repository}-`),
});

/** Every package of the scope the framework publishes, by name; made on each look, so that nothing can change the table a look reads. */
const frameworkProvenance = (): Readonly<Record<string, FrameworkOrigin>> => ({
  "@agboss/core": { repository: CORE, workflow: RELEASE, ref: tags("") },
  "@agboss/cli": { repository: CORE, workflow: RELEASE, ref: tags("") },
  "@agboss/langfuse": {
    repository: CORE,
    workflow: ".github/workflows/release-langfuse.yml",
    ref: tags("langfuse-"),
  },
  "@agboss/skills": {
    repository: CORE,
    workflow: ".github/workflows/release-skills.yml",
    ref: tags("skills-"),
  },
  "@agboss/postgres": satellite("postgres"),
  "@agboss/mongodb": satellite("mongodb"),
  "@agboss/redis": satellite("redis"),
  // #1520, #1535: the 0.1.3 cars — a store and the three channel transports
  "@agboss/mysql": satellite("mysql"),
  "@agboss/github": satellite("github"),
  "@agboss/telegram": satellite("telegram"),
  "@agboss/slack": satellite("slack"),
  // #701: the 0.1.4 OpenSearch knowledge-base car
  "@agboss/opensearch": satellite("opensearch"),
});

/** The origin of `name` when it is a package of the framework; undefined for any other name (own properties only). */
export function originOf(name: string): FrameworkOrigin | undefined {
  const table = frameworkProvenance();
  return Object.hasOwn(table, name) ? table[name] : undefined;
}
