import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ScaffoldUsageError } from "../scaffold/errors.js";
import { placeTests } from "../scaffold/test-location.js";
import { filesUnder, textOf } from "./files.js";
import { TOOL_NAME, toolStem, type diffOf } from "./provenance.js";

type Diff = ReturnType<typeof diffOf>;

/** The folders the generator writes in: plain relative names of letters, digits, `.`, `_` and `-`, never one that climbs. */
const SAFE_DIR = /^[\w.-][\w./-]*$/u;

/** Whether a path the sync would delete is a relative one that never climbs: the last guard before anything is deleted. */
function staysInside(path: string): boolean {
  return !isAbsolute(path) && !path.split(/[\\/]/u).includes("..");
}

/** The stems a text names as DTO files: `<prefix><stem>.dto.js`. */
function stemsIn(text: string, prefix: RegExp): string[] {
  return [...text.matchAll(prefix)].map((one) => String(one[1]));
}

/** The DTO files (stems) the tool files import, and those they import in turn. */
function dtoStemsOf(root: string, dir: string, tools: readonly string[]): ReadonlySet<string> {
  const found = new Set<string>();
  const queue = tools.flatMap((path) =>
    stemsIn(textOf(root, path), /\.\.\/dto\/([\w-]+)\.dto\.js/gu),
  );
  for (const stem of queue) {
    if (found.has(stem)) continue;
    found.add(stem);
    const file = `${dir}/dto/${stem}.dto.ts`;
    if (existsSync(join(root, file)))
      queue.push(...stemsIn(textOf(root, file), /\.\/([\w-]+)\.dto\.js/gu));
  }
  return found;
}

/**
 * The files the removed operations leave: their tools, the tests of those and the DTO files no other tool reaches.
 * Only paths the generator makes are returned: a tool name that is no tool name, or a folder that is no plain folder
 * name, refuses the whole sync.
 */
export function removedFiles(root: string, dir: string, diff: Diff): string[] {
  const odd = diff.removed.find((tool) => !TOOL_NAME.test(tool));
  if (odd !== undefined)
    throw new ScaffoldUsageError(`${JSON.stringify(odd)} is no tool name: nothing is synced`);
  if (!SAFE_DIR.test(dir) || dir.split("/").includes(".."))
    throw new ScaffoldUsageError(
      `${JSON.stringify(dir)} is not a folder this generator writes in: nothing is synced`,
    );
  const there = (paths: readonly string[]): string[] =>
    paths.filter((path) => existsSync(join(root, path)));
  const toolsDir = `${dir}/tools`;
  const stems = diff.removed.map(toolStem);
  const tools = there(stems.map((stem) => `${toolsDir}/${stem}.tool.ts`));
  const others = filesUnder(root, toolsDir).filter(
    (path) => path.endsWith(".tool.ts") && !tools.includes(path),
  );
  const kept = dtoStemsOf(root, dir, others);
  const orphans = [...dtoStemsOf(root, dir, tools)].filter((stem) => !kept.has(stem));
  // a test is placed where the project's test config looks; only the path of a file is read, its content is its path
  const tests = placeTests(
    root,
    stems.map((stem) => ({ path: `${toolsDir}/${stem}.tool.test.ts`, content: stem })),
  ).map((file) => file.path);
  const all = [
    ...tools,
    ...there([...tests, ...orphans.map((stem) => `${dir}/dto/${stem}.dto.ts`)]),
  ];
  // a test path comes from the project's test config: whatever it says, nothing outside the project is deleted
  const outside = all.find((path) => !staysInside(path));
  if (outside !== undefined)
    throw new ScaffoldUsageError(
      `${JSON.stringify(outside)} is not a file inside the project: nothing is synced`,
    );
  return all;
}
