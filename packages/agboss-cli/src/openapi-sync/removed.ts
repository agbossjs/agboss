import { existsSync } from "node:fs";
import { join } from "node:path";
import { placeTests } from "../scaffold/test-location.js";
import { ScaffoldUsageError } from "../scaffold/errors.js";
import { filesUnder, textOf } from "./files.js";
import { TOOL_NAME, type diffOf } from "./provenance.js";

type Diff = ReturnType<typeof diffOf>;

/** The DTO files (stems) the tool files import, and those they import in turn. */
function dtoStemsOf(root: string, dir: string, tools: readonly string[]): ReadonlySet<string> {
  const found = new Set<string>();
  const queue = tools.flatMap((path) =>
    existsSync(join(root, path))
      ? [...textOf(root, path).matchAll(/\.\.\/dto\/([\w-]+)\.dto\.js/gu)].map(
          (one) => one[1] ?? "",
        )
      : [],
  );
  for (const stem of queue) {
    if (found.has(stem)) continue;
    found.add(stem);
    const file = `${dir}/dto/${stem}.dto.ts`;
    if (existsSync(join(root, file)))
      queue.push(
        ...[...textOf(root, file).matchAll(/\.\/([\w-]+)\.dto\.js/gu)].map((one) => one[1] ?? ""),
      );
  }
  return found;
}

/** The files the removed operations leave: their tools, the tests of those and the DTO files no other tool reaches. */
export function removedFiles(root: string, dir: string, diff: Diff): string[] {
  const odd = diff.removed.find((tool) => !TOOL_NAME.test(tool));
  if (odd !== undefined)
    throw new ScaffoldUsageError(`${JSON.stringify(odd)} is no tool name: nothing is synced`);
  const tools = diff.removed.map((tool) => `${dir}/tools/${tool.replace(/-tool$/u, "")}.tool.ts`);
  const kept = dtoStemsOf(
    root,
    dir,
    filesUnder(root, `${dir}/tools`).filter(
      (path) => path.endsWith(".tool.ts") && !tools.includes(path),
    ),
  );
  const orphans = [...dtoStemsOf(root, dir, tools)].filter((stem) => !kept.has(stem));
  const tests = tools.map(
    (path) =>
      placeTests(root, [{ path: path.replace(/\.ts$/u, ".test.ts"), content: "" }])[0]?.path ?? "",
  );
  const all = [...tools, ...tests, ...orphans.map((stem) => `${dir}/dto/${stem}.dto.ts`)].filter(
    (path) => path !== "" && existsSync(join(root, path)),
  );
  // only the paths the generator itself makes are deleted: a name from anywhere else aborts the whole sync
  const own = /^[\w./-]*\/(?:tools|dto)\/[a-z0-9]+(?:-[a-z0-9]+)*\.(?:tool|dto|tool\.test)\.ts$/u;
  const foreign = all.find((path) => path.includes("..") || !own.test(path));
  if (foreign !== undefined)
    throw new ScaffoldUsageError(
      `${JSON.stringify(foreign)} is not a file this generator makes: nothing is synced`,
    );
  return all;
}
