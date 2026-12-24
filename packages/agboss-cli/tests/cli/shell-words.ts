import { execFileSync } from "node:child_process";

/** An id as a hostile or careless user may name a thing: a quote, a space, a command substitution. */
export const NASTY = `b'1 "x" $(touch ran) ;\`id\``;

/** The words after `agboss` as a POSIX shell reads `line`. */
export function wordsOf(line: string): readonly string[] {
  const script = `agboss() { for word in "$@"; do printf '%s\\0' "$word"; done; }\n${line}`;
  return execFileSync("/bin/sh", ["-c", script], { encoding: "utf8" }).split("\0").slice(0, -1);
}
