/**
 * #1647 AC1: no doc states a lease renewal interval other than `RENEW_EVERY` (a quarter of the 30 s
 * lease: 7.5 s). The docs said 10 s after #928 moved the interval; the figure is read from the code
 * here, so the next move of `RENEW_EVERY` fails this test instead of leaving a stale doc.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RENEW_EVERY } from "../../src/app/lease-fence.js";

const repo = new URL("../../../../", import.meta.url).pathname;

/** Docs that describe the code as it is now. The changelogs keep what each release said then. */
const HISTORY = new Set(["CHANGELOG.md", "wiki/Changelog.md"]);

function markdownIn(folder: string): string[] {
  return readdirSync(join(repo, folder), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join(entry.parentPath, entry.name).slice(repo.length));
}

const docs = [
  "README.md",
  "CLAUDE.md",
  ...markdownIn("wiki"),
  ...markdownIn("packages/agboss/skills"),
].filter((doc) => !HISTORY.has(doc));

/** The seconds of a figure written as `7.5 s`. */
const NUMBER = String.raw`(\d+(?:\.\d+)?)\s*s\b`;
const STATEMENTS = [
  // "renewed every 7.5 s", "renews each lease it holds every 7.5 s"
  new RegExp(String.raw`\brenew(?:ed|s)\s+[a-z ]{0,30}?\bevery\s+${NUMBER}`, "g"),
  // "within one lease renewal (7.5 s, or …)", "lease renewal (every 7.5 s"
  new RegExp(String.raw`\blease renewal \((?:every\s+)?${NUMBER}`, "g"),
  // "a holder that has not yet seen the request at a renewal (up to 7.5 s)": Guarantees P7 said 10 s with this wording
  new RegExp(String.raw`\bat a renewal \((?:up to\s+)?${NUMBER}`, "g"),
];

/** Every interval a doc states for the lease renewal: the figure and the doc it is in. */
function statedIntervals(): { doc: string; seconds: number }[] {
  return docs.flatMap((doc) => {
    // a line break inside a statement reads as a space
    const text = readFileSync(join(repo, doc), "utf8").replace(/\s+/g, " ");
    return STATEMENTS.flatMap((statement) =>
      [...text.matchAll(statement)].map((found) => ({ doc, seconds: Number(found[1]) })),
    );
  });
}

describe("#1647 AC1: the docs state the lease renewal interval of the code", () => {
  it("AC1: RENEW_EVERY is 7.5 s, a quarter of the 30 s lease", () => {
    expect(Number(RENEW_EVERY)).toBe(7_500);
  });

  it("AC1: every stated renewal interval equals RENEW_EVERY", () => {
    const stated = statedIntervals();

    // the scan finds the statements the docs have today, so a pattern that stopped matching fails here
    expect(stated.length).toBeGreaterThanOrEqual(11);
    const wrong = stated.filter(({ seconds }) => seconds * 1_000 !== Number(RENEW_EVERY));
    expect(wrong).toEqual([]);
  });
});
