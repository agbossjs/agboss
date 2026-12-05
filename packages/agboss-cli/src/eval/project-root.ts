import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** The nearest folder above `file` with a `package.json`: the project the file is in; the working directory when none. */
export function projectRootOf(file: string, cwd: string): string {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir))
    if (existsSync(join(dir, "package.json"))) return dir;
  return cwd;
}
