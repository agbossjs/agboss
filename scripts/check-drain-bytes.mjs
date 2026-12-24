#!/usr/bin/env node
// Every socket write that waits for `drain` writes bytes (#1252, after #1232 / #1140). On Node 24 a
// writer that writes a long non-ASCII *string* the socket did not take whole and then waits for
// `drain` can wait for ever: the event is never emitted. Only such a writer stalls (`res.end(string)`
// and a write that never waits deliver). The drain-waiting writers of the repository are `writeSse`
// (`packages/agboss/src/a2a/server/a2a-sse-write.ts`) and the control plane's JSON lines (`ndjson.ts`, #1626): both write
// `Buffer.from(…)`.
//   - a listener for `drain` (`on` / `once` / `addListener` / `events.once(x, "drain")`) in any other
//     file → fail: send through `writeSse`, or write bytes and extend ALLOWED with the file;
//   - in an allowed file, a `.write(` whose argument is not bytes (`Buffer.…`, `new Uint8Array(…)`) → fail.
// `npm run check:drain-bytes`, part of `make check`. Exit 0 clean, 1 with every finding listed.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** The files that wait for `drain`, relative to the repository root. */
export const ALLOWED = new Set([
  "packages/agboss/src/a2a/server/a2a-sse-write.ts",
  // #1617: relays the `drain` of its in-memory socket to the response and writes nothing itself; that socket takes every
  // write whole, a string as bytes (`tests/http/app-fetch-bridge.test.ts` pipes long non-ASCII strings through it)
  "packages/agboss/src/http/app-fetch-bridge.ts",
  "packages/agboss/src/http/control-plane/ndjson.ts",
]);

const SELF = "scripts/check-drain-bytes.mjs";
const DIRS = ["packages", "examples", "scripts", "tests"];
const SKIP = new Set(["node_modules", "dist", "coverage", ".agboss", ".packed", ".stryker-tmp"]);
const SOURCE = /\.[cm]?[jt]sx?$/u;
const QUOTE = "[\"'`]";
/** `x.on("drain", …)`, `x.once('drain', …)`, `addListener`, `prependOnceListener`, `once(x, "drain")`. */
const WAITS = new RegExp(
  `(?:\\.\\s*(?:on|once|addListener|prependListener|prependOnceListener)\\(\\s*${QUOTE}drain${QUOTE})` +
    `|(?:\\bonce\\([^()]*,\\s*${QUOTE}drain${QUOTE})`,
  "gu",
);
const WRITE = /\.write\(\s*([^;]*)/gu;
const BYTES = /^(?:Buffer\.|new\s+Uint8Array\()/u;

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** Every finding of one file's text: `file:line: …`. */
export function findingsOf(text, file) {
  const findings = [];
  const waits = [...text.matchAll(WAITS)];
  if (waits.length === 0) return findings;
  if (!ALLOWED.has(file)) {
    for (const match of waits)
      findings.push(
        `${file}:${String(lineOf(text, match.index))}: waits for "drain": a write that waits for ` +
          "drain must write bytes (Node 24 stalls on a string) — go through writeSse, or write " +
          "Buffer.from(…) and list the file in scripts/check-drain-bytes.mjs",
      );
    return findings;
  }
  for (const match of text.matchAll(WRITE)) {
    const argument = (match[1] ?? "").trim();
    if (BYTES.test(argument)) continue;
    findings.push(
      `${file}:${String(lineOf(text, match.index))}: .write(${argument.slice(0, 40)}…) in a file that ` +
        "waits for drain: write bytes (Buffer.from(…)), never a string",
    );
  }
  return findings;
}

function* sources(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (SKIP.has(name) || name.startsWith(".git") || name.startsWith(".stryker-tmp")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (SOURCE.test(name)) yield path;
  }
}

/** Every finding in the sources under `root`; a file of `ALLOWED` that is gone is one too. */
export function problemsOf(root) {
  const findings = [];
  const seen = new Set();
  for (const dir of DIRS)
    for (const path of sources(join(root, dir))) {
      const file = relative(root, path).split("\\").join("/");
      if (file === SELF) continue; // its own patterns and prose name the event
      seen.add(file);
      findings.push(...findingsOf(readFileSync(path, "utf8"), file));
    }
  for (const file of ALLOWED)
    if (!seen.has(file)) findings.push(`${file}: listed as a drain-waiting writer but not found`);
  return findings;
}

function main(args) {
  const root = resolve(args[0] ?? new URL("..", import.meta.url).pathname);
  const findings = problemsOf(root);
  for (const finding of findings) console.error(finding);
  if (findings.length > 0) {
    console.error(`check:drain-bytes: ${String(findings.length)} finding(s)`);
    return 1;
  }
  console.log("check:drain-bytes: every drain-waiting write is on bytes");
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === new URL(import.meta.url).pathname)
  process.exitCode = main(process.argv.slice(2));
