import { execFileSync } from "node:child_process";

/** An id as a hostile or careless user may name a thing: a quote, a space, a command substitution. */
export const NASTY = `b'1 "x" $(echo ran) ;\`id\``;

/** A shell and the options it starts with. */
export type Shell = readonly [file: string, ...options: string[]];

/** The words after `agboss` as a shell reads `line` in `cwd`. */
export function wordsOf(line: string, shell: Shell = ["/bin/sh"], cwd?: string): readonly string[] {
  const [file, ...options] = shell;
  const script = `agboss() { for word in "$@"; do printf '%s\\0' "$word"; done; }\n${line}`;
  return execFileSync(file, [...options, "-c", script], { encoding: "utf8", cwd })
    .split("\0")
    .slice(0, -1);
}
