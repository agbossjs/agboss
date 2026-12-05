import { isAbsolute, relative, resolve, sep } from "node:path";
import { SurfaceError } from "@agboss/core/internal";

/**
 * The files of the project's policy area (#1466, decision 113, ADR-0038): every file of the project
 * outside a fixed set of working directories (code, tests, suites), ephemeral output and secrets — path to
 * the sha256 of its bytes. No file is read as code: a config the test runner loads, a lockfile, a script,
 * a CI definition are in the digest because they are files, not because anything understood them. A link
 * in the area, a name the scan cannot say and a git that cannot list the files fail closed.
 */

/** Never in the policy area: the code and tests the other checks cover, the surfaces that are protected another way, and the ephemeral. */
const DEFAULT_EXCLUDED = [
  "src/**",
  "tests/**",
  "eval-suites/**",
  "signers.jsonl",
  "eval/approvals.jsonl",
  "eval/labels/**",
  ".git/**",
  "node_modules/**",
  ".agboss/**",
  "coverage/**",
  "__cassettes__/**",
  "**/*.cassette.json",
  "**/*.tool-cassette.json",
] as const;

/** A secrets file: out of the area when untracked; tracked in git it fails closed (a leak and a policy input at once). */
const SECRETS = [".env", ".env.local", ".env.*.local"] as const;

/** Runner, bundler, linter and compiler configs (the last name of a path: it has no `/`): in the area wherever they are, even under `src/**` or `tests/**` and whatever `policy.exclude` says. */
const PINNED_NAME =
  /^(?:vitest\.(?:config|workspace)|vite\.config|eslint\.config)\..+|^tsconfig(?:\..+)?\.json$/u;

/** Paths a `policy.exclude` may never take out: the gate policy, CI, scripts, the manifest and the lockfiles. */
const NEVER_EXCLUDED = [
  "gates.yaml",
  "gates.yml",
  ".github",
  ".github/workflows/ci.yml",
  "scripts",
  "scripts/check.mjs",
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
] as const;

/** The default folder of a build's output, when `gates.yaml` names none. */
const DEFAULT_OUTPUT_DIRECTORY = "dist";

export const fail = (path: string, reason: string): SurfaceError =>
  new SurfaceError({ path, reason });

const SEGMENT = /^[^\\!?[\]{}()]+$/u;

/** A pattern of `*` (inside one name) and `**` (any number of folders), as a matcher of a POSIX relative path; any other pattern fails closed. */
export function globMatcherOf(pattern: unknown, where: string): (path: string) => boolean {
  if (typeof pattern !== "string" || pattern === "")
    throw fail(where, "a pattern that is not a non-empty text");
  const segments = pattern.split("/");
  // an empty segment (a leading, a trailing or a doubled `/`) is no name: `SEGMENT` wants one character at least
  if (segments.some((one) => one === "." || one === ".." || !SEGMENT.test(one)))
    throw fail(where, "a pattern the policy area cannot read (only names, * and ** are allowed)");
  const literal = (text: string): string => text.replace(/[.+^$|]/gu, "\\$&");
  const body = segments
    .map((one, at) => {
      if (one === "**") return at === segments.length - 1 ? ".+" : "(?:[^/]+/)*";
      if (one.includes("**")) throw fail(where, "a pattern with ** inside a name");
      return `${one.split("*").map(literal).join("[^/]*")}${at === segments.length - 1 ? "" : "/"}`;
    })
    .join("");
  // a pattern that names a folder takes what is in it
  const source = `^${body}(?:/.+)?$`;
  // Stryker disable next-line StringLiteral: the patterns are names, `*` and `**`, each character escaped: they mean the same with or without the `u` flag
  const regex = new RegExp(source, "u");
  return (path) => regex.test(path);
}

/** What `gates.yaml` says of the policy area: `policy.exclude`, `policy.include` and `build.outputDirectory`. */
export interface PolicyAreaSettings {
  readonly exclude?: unknown;
  readonly include?: unknown;
  readonly outputDirectory?: unknown;
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The settings of a parsed `gates.yaml`; a block of another shape fails closed. */
export function areaSettingsOf(gates: unknown): PolicyAreaSettings {
  if (gates === undefined || gates === null) return {};
  if (!isMap(gates)) throw fail("gates.yaml", "a policy that is not a map");
  const outputDirectory = isMap(gates.build) ? gates.build.outputDirectory : undefined;
  const block = gates.policy;
  if (block === undefined || block === null) return { outputDirectory };
  if (!isMap(block)) throw fail("policy", "a block that is not a map");
  const { exclude, include, ...rest } = block;
  if (Object.keys(rest).length > 0) throw fail("policy", "a line the policy area does not know");
  return { exclude, include, outputDirectory };
}

const patternsOf = (value: unknown, where: string): ((path: string) => boolean)[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw fail(where, "a list that is not a list");
  return (value as unknown[]).map((one) => globMatcherOf(one, where));
};

/** The path a folder or file named in a setting has below the project root, as POSIX text; none outside it. */
function insideOf(root: string, name: string, where: string): string {
  const path = relative(root, resolve(root, name)).split(sep).join("/");
  if (path === "" || path === ".." || path.startsWith("../") || isAbsolute(path))
    throw fail(where, "a path outside the project");
  return path;
}

/** `build.outputDirectory` as a folder inside the project, else the default one. */
function outputDirectoryOf(root: string, out: unknown): string {
  if (out !== undefined && typeof out !== "string")
    throw fail("build.outputDirectory", "a directory that is not text");
  return out === undefined
    ? DEFAULT_OUTPUT_DIRECTORY
    : insideOf(root, out, "build.outputDirectory");
}

/** The decision of one path: whether it is in the policy area. */
export function areaOf(
  root: string,
  gates: unknown,
): {
  readonly isIn: (path: string) => boolean;
  readonly hasInclude: boolean;
  /** Install output, build output, coverage and the framework's folder: left out as output, so a tracked file there is not output. */
  readonly isOutput: (path: string) => boolean;
  readonly isForced: (path: string) => boolean;
  /** A secrets file name at the project root. */
  readonly isSecret: (path: string) => boolean;
} {
  const settings = areaSettingsOf(gates);
  const outputDirectory = outputDirectoryOf(root, settings.outputDirectory);
  const isOutputPath = (path: string): boolean =>
    path.split("/").includes("node_modules") ||
    [".agboss", "coverage", outputDirectory].some(
      (dir) => path === dir || path.startsWith(`${dir}/`),
    );
  const defaults = [...DEFAULT_EXCLUDED, `${outputDirectory}/**`].map((one) =>
    // Stryker disable next-line StringLiteral: the place is said only of a pattern that cannot be read; these are the module's own, all readable
    globMatcherOf(one, "the default exclusions"),
  );
  const asked = patternsOf(settings.exclude, "policy.exclude");
  for (const match of asked)
    if (NEVER_EXCLUDED.some((one) => match(one)))
      throw fail(
        "policy.exclude",
        "a pattern that takes out the gate policy, CI, scripts, the manifest or a lockfile",
      );
  const secrets = SECRETS.map((one) =>
    // Stryker disable next-line StringLiteral: the place is said only of a pattern that cannot be read; these are the module's own, all readable
    globMatcherOf(one, "the default exclusions"),
  );
  const forced = patternsOf(settings.include, "policy.include");
  const isPinned = (path: string): boolean =>
    PINNED_NAME.test(path.slice(path.lastIndexOf("/") + 1)) && !isOutputPath(path);
  const isExcluded = (path: string): boolean =>
    [...defaults, ...secrets, ...asked].some((match) => match(path));
  return {
    // the gate's policy is in whatever the settings say: `policy.exclude` may not name it (`NEVER_EXCLUDED`)
    isIn: (path) =>
      path === ".git" || path.startsWith(".git/")
        ? false
        : isPinned(path) || !isExcluded(path) || forced.some((match) => match(path)),
    hasInclude: forced.length > 0,
    isOutput: isOutputPath,
    isSecret: (path) => secrets.some((match) => match(path)),
    isForced: (path) => forced.some((match) => match(path)),
  };
}
