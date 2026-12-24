import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The arguments of `node` that run `module` (its compiled `.js`): that file, else (run from source) the `.ts` beside it under tsx. */
export function moduleEntryOf(
  module: URL,
  exists: (file: string) => boolean = existsSync,
): readonly string[] {
  const compiled = fileURLToPath(module);
  if (exists(compiled)) return [compiled];
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  return ["--import", tsx, compiled.replace(/\.js$/, ".ts")];
}
