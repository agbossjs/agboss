import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Class } from "@agboss/core";
import { canonicalDigest } from "@agboss/core/internal";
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

/** The files of `dir` the closure cannot see, POSIX paths relative to `root`, sorted. */
function dataFilesOf(root: string, dir: string): readonly string[] {
  const found: string[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name) && !entry.name.startsWith(".")) walk(join(at, entry.name));
      } else if (entry.isFile()) {
        const path = relative(root, join(at, entry.name)).split("\\").join("/");
        if (OWN_REASON.test(entry.name)) continue;
        if (!CODE.test(entry.name) || PROFILE.test(path)) found.push(path);
      }
    }
  };
  walk(dir);
  return found.sort();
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
    (path) => [path, fileDigestOf(join(root, path))] as const,
  );
  return {
    digest: canonicalDigest({ code, data }),
    isComplete: context.closureOf(application) === "complete",
  };
}
