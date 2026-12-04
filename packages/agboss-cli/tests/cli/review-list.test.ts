/**
 * #870 — the drafts files `eval review --list` shows beside the ledger's items: a draft gates nothing,
 * and a file that is not a drafts file is listed with its problem, never skipped.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { draftsOf, pageOf, type ReviewItem } from "../../src/eval/review-list.js";

const dir = mkdtempSync(join(tmpdir(), "agboss-drafts-"));
const draft = (needs: string[]) => ({ name: "d", source: "structural", needs });
writeFileSync(
  join(dir, "a.eval-drafts.json"),
  JSON.stringify({
    kind: "agboss.eval-drafts",
    drafts: [draft([]), draft(["input"]), draft(["input"])],
    unresolved: [{ what: "route X", reason: "no run reaches it" }],
  }),
);
writeFileSync(join(dir, "b.eval-drafts.json"), '{"kind":"other"}');
writeFileSync(join(dir, "c.eval-drafts.json"), "not json");

describe("draftsOf", () => {
  it("counts the drafts, those that still need an input and the unresolved; names a file it cannot read", () => {
    const listed = draftsOf(
      new Map([
        ["a", join(dir, "a.eval-suite.ts")],
        ["b", join(dir, "b.eval-suite.ts")],
        ["c", join(dir, "c.eval-suite.ts")],
        ["none", join(dir, "none.eval-suite.ts")],
      ]),
    );

    expect(listed.map((one) => [one.suite, one.drafts, one.needInput, one.unresolved])).toEqual([
      ["a", 3, 2, 1],
      ["b", 0, 0, 0],
      ["c", 0, 0, 0],
    ]);
    expect(listed[1]?.problem).toContain("not a drafts file");
    expect(listed[2]?.problem).toBeDefined();
    expect(listed[0]?.next).toContain("gates nothing");
  });
});

describe("pageOf", () => {
  const items = ["a", "b", "c"].map((itemId): ReviewItem => ({
    itemId,
    itemKind: "case",
    state: "draft",
    since: null,
    changed: ["(new)"],
    signWith: "",
  }));

  it("a page ends where the cursor of the next begins; the last page has none", () => {
    const first = pageOf(items, 2, undefined);
    const second = pageOf(items, 2, first.nextCursor);

    expect([first.items.map((one) => one.itemId), first.nextCursor]).toEqual([["a", "b"], "b"]);
    expect([first.totalCount, first.truncated]).toEqual([3, true]);
    expect([second.items.map((one) => one.itemId), second.nextCursor, second.truncated]).toEqual([
      ["c"],
      undefined,
      false,
    ]);
  });
});
