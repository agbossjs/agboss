/**
 * #870, #1494, #1467: `eval review --list` — the item a person signs and the command that signs it, the order and the pages of the
 * waiting items, the limit that sizes a page, and the drafts files beside the suites.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { ChangeGroup } from "@agboss/core/internal";
import type { Analysis } from "../../src/eval/approve-analysis.js";

const mocks = vi.hoisted(() => ({ waitingOf: vi.fn() }));
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  waitingOf: mocks.waitingOf,
}));

const { DEFAULT_LIMIT, draftsOf, limitOf, pageOf, reviewItemsOf } =
  await import("../../src/eval/review-list.js");

const waiting = (itemId: string, over: Record<string, unknown> = {}) => ({
  itemId,
  itemKind: itemId.split(":")[0],
  state: "stale",
  since: "2031-01-01T00:00:00Z",
  ...over,
});
const analysis = asFixture<Analysis>({ surfaces: new Map() });

describe("reviewItemsOf", () => {
  beforeEach(() => mocks.waitingOf.mockReset());

  it("lists each waiting item with its state, since when, what changed and the command that signs it, in id order", () => {
    mocks.waitingOf.mockReturnValue([
      waiting("suite-policy:s", { state: "draft", since: undefined }),
      waiting("case:s/b"),
      waiting("case:s/a"),
    ]);
    const groups = [
      { itemIds: ["case:s/a"], parts: ["input", "expected"] },
      { itemIds: ["case:s/b", "other"], parts: ["tools"] },
    ];

    const items = reviewItemsOf([], analysis, asFixture<ChangeGroup[]>(groups), "s");

    expect(items).toEqual([
      {
        itemId: "case:s/a",
        itemKind: "case",
        state: "stale",
        since: "2031-01-01T00:00:00Z",
        changed: ["input", "expected"],
        signWith: "agboss eval approve --item case:s/a --suite s --key <your key>",
      },
      {
        itemId: "case:s/b",
        itemKind: "case",
        state: "stale",
        since: "2031-01-01T00:00:00Z",
        changed: ["tools"],
        signWith: "agboss eval approve --item case:s/b --suite s --key <your key>",
      },
      {
        itemId: "suite-policy:s",
        itemKind: "suite-policy",
        state: "draft",
        since: null,
        changed: ["(unknown)"],
        signWith: "agboss eval approve --item suite-policy:s --suite s --key <your key>",
      },
    ]);
  });

  it("keeps the order of the waiting items that share an id (many of them: the sort is stable)", () => {
    mocks.waitingOf.mockReturnValue(
      Array.from({ length: 300 }, (_, at) =>
        waiting(`case:s/k${String(at % 7)}`, { state: `n${String(at)}` }),
      ),
    );

    const items = reviewItemsOf([], analysis, [], "s");

    const expected = Array.from({ length: 300 }, (_, at) => at)
      .sort((a, b) => (a % 7) - (b % 7) || a - b)
      .map((at) => `n${String(at)}`);
    expect(items.map((one) => one.state)).toEqual(expected);
  });

  it("signs an item of a project with no suite named without a --suite", () => {
    mocks.waitingOf.mockReturnValue([waiting("judge:j")]);

    expect(reviewItemsOf([], analysis, [], undefined)[0]?.signWith).toBe(
      "agboss eval approve --item judge:j --key <your key>",
    );
  });
});

describe("pageOf", () => {
  const items = ["a", "b", "c", "d"].map((itemId) => ({
    itemId,
    itemKind: "case",
    state: "draft",
    since: null,
    changed: ["(new)"],
    signWith: "",
  }));
  const ids = (page: { items: readonly { itemId: string }[] }) =>
    page.items.map((one) => one.itemId);

  it("is the first items up to the limit, with the cursor of the next page when more follow", () => {
    const page = pageOf(items, 2, undefined);

    expect(ids(page)).toEqual(["a", "b"]);
    expect(page).toMatchObject({ totalCount: 4, truncated: true, nextCursor: "b" });
  });

  it("is the items after the cursor, strictly", () => {
    expect(ids(pageOf(items, 10, "b"))).toEqual(["c", "d"]);
    expect(ids(pageOf(items, 10, "d"))).toEqual([]);
    expect(pageOf(items, 10, "b").totalCount).toBe(4);
  });

  it("is not truncated when what is left is exactly the limit, or less, and has no cursor then", () => {
    for (const limit of [4, 5]) {
      const page = pageOf(items, limit, undefined);
      expect(page.truncated).toBe(false);
      expect(page.nextCursor).toBeUndefined();
    }
    expect(pageOf(items, 3, "a").truncated).toBe(false);
    expect(pageOf(items, 2, "a").truncated).toBe(true);
    expect(pageOf([], 5, undefined)).toEqual({ items: [], totalCount: 0, truncated: false });
  });

  it("is an empty page that is cut short, with no cursor, for a limit of 0: there is no id to go on from", () => {
    expect(pageOf(items, 0, undefined)).toEqual({
      items: [],
      totalCount: 4,
      truncated: true,
      nextCursor: undefined,
    });
    expect(pageOf([], 0, undefined).truncated).toBe(false);
  });
});

describe("--limit", () => {
  it("is 50 when absent, and a whole number from 1 otherwise", () => {
    expect(DEFAULT_LIMIT).toBe(50);
    expect(limitOf(undefined)).toBe(50);
    expect(limitOf("1")).toBe(1);
    expect(limitOf("200")).toBe(200);
  });

  it.each(["0", "-3", "1.5", "many", "", "NaN"])("refuses %j, naming what it got", (given) => {
    expect(() => limitOf(given)).toThrow(
      expect.objectContaining({
        kind: "usage",
        code: "usage.option-value",
        message: `option --limit needs a whole number from 1, got "${given}" — see agboss help eval review`,
      }),
    );
  });
});

describe("the drafts files beside the suites", () => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-review-edges-"));
  const put = (name: string, text: string): string => {
    writeFileSync(join(dir, `${name}.eval-drafts.json`), text);
    return join(dir, `${name}.eval-suite.ts`);
  };

  it("are listed by suite name, each with the file, the next step and its counts, a draft with no needs counted as needing nothing", () => {
    const files = new Map([
      [
        "b-suite",
        put(
          "b-suite",
          JSON.stringify({
            kind: "agboss.eval-drafts",
            drafts: [{ needs: [] }, { needs: "input" }, {}],
            unresolved: [],
          }),
        ),
      ],
      [
        "a-suite",
        put(
          "a-suite",
          JSON.stringify({
            kind: "agboss.eval-drafts",
            drafts: [{ needs: ["x"] }],
            unresolved: [1, 2],
          }),
        ),
      ],
    ]);

    expect(draftsOf(files)).toEqual([
      {
        suite: "a-suite",
        file: join(dir, "a-suite.eval-drafts.json"),
        next: "a draft gates nothing: copy the ones you mean into the suite's cases with their expectation, then `agboss eval approve` signs them",
        drafts: 1,
        needInput: 1,
        unresolved: 2,
      },
      {
        suite: "b-suite",
        file: join(dir, "b-suite.eval-drafts.json"),
        next: "a draft gates nothing: copy the ones you mean into the suite's cases with their expectation, then `agboss eval approve` signs them",
        drafts: 3,
        needInput: 0,
        unresolved: 0,
      },
    ]);
  });

  it.each([
    ["JSON null", "null"],
    ["another kind", JSON.stringify({ kind: "x", drafts: [], unresolved: [] })],
    [
      "drafts that are no list",
      JSON.stringify({ kind: "agboss.eval-drafts", drafts: {}, unresolved: [] }),
    ],
    [
      "unresolved that is no list",
      JSON.stringify({ kind: "agboss.eval-drafts", drafts: [], unresolved: 0 }),
    ],
  ])("name a file that is %s as one that is not a drafts file", (_name, text) => {
    const listed = draftsOf(new Map([["s", put("s", text)]]));

    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      drafts: 0,
      needInput: 0,
      unresolved: 0,
      problem: "not a drafts file (kind agboss.eval-drafts)",
    });
  });

  it("name a file that is no JSON with the reader's own words", () => {
    const listed = draftsOf(new Map([["s", put("s", "{ nope")]]));

    expect(listed[0]?.problem).toMatch(/JSON/u);
  });
});
