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
}

const CORE = "https://github.com/agbossjs/agboss";
const RELEASE = ".github/workflows/release.yml";

/** Every package of the scope the framework publishes, by name. */
export const FRAMEWORK_PROVENANCE: Readonly<Record<string, FrameworkOrigin>> = Object.freeze({
  "@agboss/core": { repository: CORE, workflow: RELEASE },
  "@agboss/cli": { repository: CORE, workflow: RELEASE },
  "@agboss/langfuse": { repository: CORE, workflow: ".github/workflows/release-langfuse.yml" },
  "@agboss/skills": { repository: CORE, workflow: ".github/workflows/release-skills.yml" },
  "@agboss/postgres": { repository: "https://github.com/agbossjs/postgres", workflow: RELEASE },
  "@agboss/mongodb": { repository: "https://github.com/agbossjs/mongodb", workflow: RELEASE },
  "@agboss/redis": { repository: "https://github.com/agbossjs/redis", workflow: RELEASE },
});

/** The origin of `name` when it is a package of the framework; undefined for any other name (own properties only). */
export function originOf(name: string): FrameworkOrigin | undefined {
  return Object.hasOwn(FRAMEWORK_PROVENANCE, name) ? FRAMEWORK_PROVENANCE[name] : undefined;
}

/** Whether `name` is in the framework's scope, listed or not. */
export const isFrameworkPackage = (name: string): boolean => name.startsWith("@agboss/");
