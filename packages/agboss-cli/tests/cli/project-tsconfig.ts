import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The tsconfig.json a project of a test has, as a real one does (#1467): the digests an approval stands on read the code with the
 * project's own compiler options, and a project without one is refused, never read with defaults.
 */
export function writeProjectTsconfig(root: string): void {
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        experimentalDecorators: true,
        skipLibCheck: true,
        types: [],
      },
    }),
  );
}
