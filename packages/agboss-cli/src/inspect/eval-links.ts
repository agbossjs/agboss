import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { cassetteFilesUnder, checkCassettes } from "@agboss/core/internal";
import type { AssembledWorkflow } from "@agboss/core/internal";
import { readIntentFiles } from "../eval/intent-files.js";
import type { InspectCassette, InspectEvals } from "./types.js";

/**
 * What names a component outside its own source (#1625): the eval suites and cases that mention it, the intent
 * change files whose `scope.nodes` list it, and the VCR cassettes that hold its interactions (with whether they are
 * stale). Read from files, nothing run.
 */

const SUITE_FILE = /\.eval-suite\.[cm]?tsx?$/u;
const CASE_NAME = /\bname:\s*["']([^"']+)["']/gu;

function walk(dir: string, skip: ReadonlySet<string>): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    if (skip.has(name)) return [];
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return [];
    return stat.isDirectory() ? walk(path, skip) : [path];
  });
}

/** The suites that mention `names` (a kebab name or a class name), each with its case names, and the intents scoped to `names`. */
export function evalLinksOf(root: string, names: readonly string[]): InspectEvals {
  const suites = walk(join(root, "eval-suites"), new Set(["intent-changes", "node_modules"]))
    .filter((file) => SUITE_FILE.test(file))
    .flatMap((file) => {
      const text = readFileSync(file, "utf8");
      if (!names.some((name) => text.includes(name))) return [];
      const [suite] = [...text.matchAll(CASE_NAME)];
      const cases = [...text.matchAll(CASE_NAME)].slice(1).map((match) => match[1] ?? "");
      return [{ suite: suite?.[1] ?? "", file: relative(root, file).split("\\").join("/"), cases }];
    });
  const found = readIntentFiles(root);
  const intents = [...found.intents.entries()]
    .filter(([, current]) =>
      (current.intent.scope.nodes ?? []).some((node) => names.includes(node)),
    )
    .map(([id]) => found.files.get(id) ?? id)
    .sort();
  return { suites, intents };
}

/** The cassettes under the root that hold an interaction of `name`, with the count and whether the check calls them stale. */
function readCassetteInteractions(
  file: string,
): readonly { readonly component?: string }[] | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      readonly interactions?: readonly { readonly component?: string }[];
    };
    return parsed.interactions ?? [];
  } catch {
    return undefined;
  }
}

export function cassetteLinksOf(
  root: string,
  workflows: readonly AssembledWorkflow[],
  name: string,
): readonly InspectCassette[] {
  return workflowCassetteLinksOf(root, workflows, [name]);
}

/** The cassettes under the root that hold an interaction of any component in `names`, once per cassette file. */
export function workflowCassetteLinksOf(
  root: string,
  workflows: readonly AssembledWorkflow[],
  names: readonly string[],
): readonly InspectCassette[] {
  const wanted = new Set(names);
  const files = cassetteFilesUnder(root);
  const stale = checkCassettes(files, workflows).stale;
  return files.flatMap((file): InspectCassette[] => {
    const interactions = readCassetteInteractions(file);
    if (interactions === undefined) return [];
    const count = interactions.filter(
      (one) => one.component !== undefined && wanted.has(one.component),
    ).length;
    if (count === 0) return [];
    return [
      {
        file: relative(root, file).split("\\").join("/"),
        interactions: count,
        stale: stale.some((one) => one.file === file && wanted.has(one.component)),
      },
    ];
  });
}
