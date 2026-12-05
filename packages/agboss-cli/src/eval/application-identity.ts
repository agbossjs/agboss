import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Class } from "@agboss/core";
import { canonicalDigest } from "@agboss/core/internal";
import { compareText } from "../analysis/closure-text.js";
import type { SourceContext } from "./source-context.js";

/**
 * What a suite of a WORKFLOW runs on (#863): the whole application. A workflow's code reaches agents, tools,
 * guardrails, DTOs and the providers the application lists, so until the build manifest (#1461) gives every node
 * its own digest, a change to any component the application's code reaches is a change to every workflow suite:
 * the source closure of the `@Application` class (format-independent, #1466), with the files that closure cannot
 * see — the profiles (`config/<name>.config.*`), the prompt texts, the data (yaml, json, markdown, text) — read
 * as the bytes they are, line ends normalized. A suite of one node runs the node alone and is covered by its own
 * surfaces.
 */

const CODE = /\.(?:[cm]?[jt]sx?)$/;
const PROFILE = /(?:^|\/)config\/[^/]+\.config\.[cm]?[jt]s$/;
/** What the project's own policy and runtime identity already name (`projectPolicy`, `lockfileDigest`): not counted twice. */
const OWN_REASON =
  /^(?:tsconfig[^/]*\.json|package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|gates\.ya?ml)$/;
const SKIPPED = new Set(["node_modules", "dist", "build", "coverage", "eval-suites"]);

/** A file the closure cannot see: where it is, and its path as the digest names it (POSIX, relative to the root). */
interface DataFile {
  readonly path: string;
  readonly file: string;
}

/** The files of `dir` the closure cannot see, sorted by their paths. */
function dataFilesOf(root: string, dir: string): readonly DataFile[] {
  const found: DataFile[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name) && !entry.name.startsWith(".")) walk(join(at, entry.name));
      } else if (entry.isFile()) {
        const file = join(at, entry.name);
        const path = relative(root, file).split("\\").join("/");
        if (OWN_REASON.test(entry.name)) continue;
        if (!CODE.test(entry.name) || PROFILE.test(path)) found.push({ path, file });
      }
    }
  };
  walk(dir);
  return found.sort((a, b) => compareText(a.path, b.path));
}

/** A file's digest, a text file's line ends read as one so macOS, Linux and Windows agree. */
function fileDigestOf(path: string): string {
  const bytes = readFileSync(path);
  const body = bytes.includes(0)
    ? bytes
    : Buffer.from(bytes.toString("utf8").replaceAll("\r\n", "\n"));
  return createHash("sha256").update(body).digest("hex");
}

/** The identity of the application a workflow suite runs on; none when the analyzer holds no `@Application` class by that name. */
export function applicationIdentityOf(
  root: string,
  applicationFile: string,
  application: Class,
  context: SourceContext,
): { readonly digest: string | undefined; readonly isComplete: boolean } {
  const code = context.sourceDigestOf?.(application);
  if (code === undefined) return { digest: undefined, isComplete: false };
  const data = dataFilesOf(root, dirname(applicationFile)).map(
    (one) => [one.path, fileDigestOf(one.file)] as const,
  );
  return {
    digest: canonicalDigest({ code, data }),
    isComplete: context.closureOf(application) === "complete",
  };
}
