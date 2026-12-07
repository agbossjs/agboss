import type { CliCode } from "./cli-codes.js";

/** The ways the tsconfig of a project fails a digest of its source (#1467): a language error, exit 3. */
const rows: readonly (readonly [string, string, string])[] = [
  [
    "source.tsconfig-missing",
    "the project has no tsconfig.json at its root, and a digest of its source (an approval's) is read with the options of that file: none is guessed",
    "add a tsconfig.json at the project's root",
  ],
  [
    "source.tsconfig-unreadable",
    "the project's tsconfig.json cannot be read, and a digest of its source is read with the options of that file",
    "make the file readable",
  ],
  [
    "source.tsconfig-invalid",
    "the project's tsconfig.json cannot be parsed whole (not JSON, or an option or an extends that does not hold), and a digest of its source is read with the options of that file",
    "fix the file: the compiler's message is in the error",
  ],
];

export const SOURCE_CODES: readonly CliCode[] = rows.map(([code, means, fix]) => ({
  code,
  kind: "language",
  means,
  fix,
}));
