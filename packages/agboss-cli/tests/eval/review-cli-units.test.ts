/**
 * #1467, #870: `agboss eval review` — what waits for a signature, read-only: for whom it is, what it says of each distinct
 * change, and what the structured view carries. The analysis and the listing of pages are given.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ItemState } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    analyse: vi.fn(),
    groupChanges: vi.fn(),
    waitingOf: vi.fn(),
    draftsOf: vi.fn(),
    limitOf: vi.fn(),
    pageOf: vi.fn(),
    reviewItemsOf: vi.fn(),
    reviewJudgeCommand: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  groupChanges: lazy("groupChanges"),
  waitingOf: lazy("waitingOf"),
}));
vi.mock("../../src/eval/approve-analysis.js", () => ({
  analyse: lazy("analyse"),
  describeGroup: (group: { label: string }) => `group ${group.label}`,
  NEEDS_SIGNING: "needs signing",
}));
vi.mock("../../src/eval/review-list.js", () => ({
  draftsOf: lazy("draftsOf"),
  limitOf: lazy("limitOf"),
  pageOf: lazy("pageOf"),
  reviewItemsOf: lazy("reviewItemsOf"),
}));
vi.mock("../../src/eval/judge-fixtures-cli.js", () => ({
  reviewJudgeCommand: lazy("reviewJudgeCommand"),
}));

const { evalReviewCommand, statesOf } = await import("../../src/eval/review-cli.js");

const said: string[] = [];
const warned: string[] = [];
const contextOf = (values: OptionValues = {}, io: object = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "eval review",
    values,
    positionals: [],
    io: { cwd: "/p", env: {}, stdinIsTTY: true, ...io },
    say: (line: string) => said.push(line),
    warn: (line: string) => warned.push(line),
  });
const status = (itemId: string, state: ItemState) => ({ itemId, state, heads: [] });

describe("the states of the items", () => {
  it("are counted, every state named, none left out", () => {
    const counts = statesOf(
      asFixture([
        status("a", ItemState.Draft),
        status("b", ItemState.Draft),
        status("c", ItemState.Approved),
        status("d", ItemState.Stale),
      ]),
    );

    expect(counts).toEqual({
      [ItemState.Draft]: 2,
      [ItemState.Approved]: 1,
      [ItemState.Stale]: 1,
      [ItemState.Retired]: 0,
      [ItemState.Orphaned]: 0,
      [ItemState.Forked]: 0,
    });
    expect(Object.keys(statesOf([])).sort()).toEqual(Object.values(ItemState).sort());
  });
});

describe("eval review", () => {
  const registry = { registry: true };
  const found = (parts: object = {}) =>
    asFixture({
      statuses: [status("case:s/a", ItemState.Draft), status("case:s/b", ItemState.Approved)],
      surfaces: new Map([["case:s/a", {}]]),
      suiteFiles: new Map([["s", "/p/s.ts"]]),
      trust: { registry },
      ...parts,
    });
  const page = { items: [{ id: "case:s/a" }], totalCount: 1, truncated: false };

  beforeEach(() => {
    said.length = 0;
    warned.length = 0;
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.analyse.mockResolvedValue(found());
    mocks.waitingOf.mockReturnValue([]);
    mocks.groupChanges.mockReturnValue([]);
    mocks.draftsOf.mockReturnValue([]);
    mocks.limitOf.mockReturnValue(50);
    mocks.pageOf.mockReturnValue(page);
    mocks.reviewItemsOf.mockReturnValue(["reviewed"]);
  });

  it("becomes the review of a judge's fixtures with --judge", async () => {
    const context = contextOf({ judge: "j" });
    mocks.reviewJudgeCommand.mockResolvedValue({ result: "fixtures" });

    expect(await evalReviewCommand(context)).toEqual({ result: "fixtures" });
    expect(mocks.reviewJudgeCommand).toHaveBeenCalledWith(context);
    expect(mocks.analyse).not.toHaveBeenCalled();
  });

  it("is for a person at a terminal: a shell with none is refused at once, and --list is the view for a script", async () => {
    for (const io of [{ stdinIsTTY: false }, { stdinIsTTY: undefined }]) {
      const error = await evalReviewCommand(contextOf({}, io)).then(
        () => undefined,
        (caught: unknown) => caught as CliError,
      );

      expect([error?.kind, error?.code]).toEqual(["usage", "usage.tty-required"]);
      expect(error?.message).toBe(
        "eval review is for a person at a terminal: agboss eval review --list --json is the read-only view for a script or an agent — see agboss help eval review",
      );
    }
    expect(mocks.analyse).not.toHaveBeenCalled();
    await expect(
      evalReviewCommand(contextOf({ list: true }, { stdinIsTTY: false })),
    ).resolves.toBeDefined();
    await expect(
      evalReviewCommand(contextOf({ list: false }, { stdinIsTTY: false })),
    ).rejects.toMatchObject({
      code: "usage.tty-required",
    });
  });

  it("says that nothing waits where nothing does", async () => {
    const context = contextOf();
    await evalReviewCommand(context);

    expect(said).toEqual(["nothing waits for a signature"]);
    expect(mocks.analyse).toHaveBeenCalledWith(context, "eval review", {
      withSourceProblems: false,
    });
  });

  it("says how many items wait and since when the oldest, then each distinct change with its first five items and how many more", async () => {
    mocks.waitingOf.mockReturnValue([
      { since: "2027-01-03" },
      { since: "2026-12-01" },
      {},
      { since: "2027-02-01" },
    ]);
    mocks.groupChanges.mockReturnValue([
      { label: "g1", itemIds: ["a", "b", "c", "d", "e"] },
      { label: "g2", itemIds: ["a", "b", "c", "d", "e", "f", "g"] },
      { label: "g3", itemIds: [] },
    ]);

    const outcome = await evalReviewCommand(contextOf());

    expect(said).toEqual([
      "4 items wait for a signature, the oldest since 2026-12-01:",
      "  group g1",
      "    a",
      "    b",
      "    c",
      "    d",
      "    e",
      "  group g2",
      "    a",
      "    b",
      "    c",
      "    d",
      "    e",
      "    … and 2 more",
      "  group g3",
    ]);
    expect((outcome.result as { since: string; waiting: number }).since).toBe("2026-12-01");
    expect((outcome.result as { waiting: number }).waiting).toBe(4);
  });

  it("names no date where none of the waiting items has one, and null in the result", async () => {
    mocks.waitingOf.mockReturnValue([{}, {}]);

    const outcome = await evalReviewCommand(contextOf());

    expect(said[0]).toBe("2 items wait for a signature:");
    expect((outcome.result as { since: unknown }).since).toBeNull();
  });

  it("warns that signing is not initialized where the project has no registry, and says so in the result", async () => {
    mocks.analyse.mockResolvedValue(found({ trust: { registry: undefined } }));

    const outcome = await evalReviewCommand(contextOf());

    expect(warned).toEqual(["needs signing"]);
    expect((outcome.result as { signingInitialized: boolean }).signingInitialized).toBe(false);
  });

  it("warns of nothing where signing is initialized", async () => {
    mocks.analyse.mockResolvedValue(found());

    const outcome = await evalReviewCommand(contextOf());

    expect(warned).toEqual([]);
    expect((outcome.result as { signingInitialized: boolean }).signingInitialized).toBe(true);
  });

  it("says what each drafts file holds: how many drafts, how many unresolved, and what is wrong with it", async () => {
    mocks.draftsOf.mockReturnValue([
      { file: "/p/a.drafts", drafts: 3, unresolved: 1 },
      { file: "/p/b.drafts", drafts: 0, unresolved: 0, problem: "not YAML" },
    ]);

    await evalReviewCommand(contextOf());

    expect(said.slice(1)).toEqual([
      "/p/a.drafts: 3 drafts (gate nothing), 1 unresolved",
      "/p/b.drafts: 0 drafts (gate nothing), 0 unresolved — not YAML",
    ]);
    expect(mocks.draftsOf).toHaveBeenCalledWith(new Map([["s", "/p/s.ts"]]));
  });

  it("returns the counts, the groups and the states of every item, and nothing of the items without --list", async () => {
    mocks.waitingOf.mockReturnValue([{ since: "2027-01-03" }]);
    mocks.groupChanges.mockReturnValue([{ label: "g1", itemIds: ["case:s/a"] }]);

    const outcome = await evalReviewCommand(contextOf());

    expect(outcome).toEqual({
      result: {
        waiting: 1,
        since: "2027-01-03",
        groups: [{ label: "g1", itemIds: ["case:s/a"] }],
        states: {
          [ItemState.Draft]: 1,
          [ItemState.Approved]: 1,
          [ItemState.Stale]: 0,
          [ItemState.Retired]: 0,
          [ItemState.Orphaned]: 0,
          [ItemState.Forked]: 0,
        },
        signingInitialized: true,
      },
    });
    expect(mocks.waitingOf).toHaveBeenCalledWith(expect.any(Array), expect.any(Map));
  });

  it("returns, with --list, the page of items the command signs each by, the total, whether it was cut, and the drafts", async () => {
    const drafts = [{ file: "/p/a.drafts", drafts: 1, unresolved: 0 }];
    mocks.draftsOf.mockReturnValue(drafts);
    mocks.groupChanges.mockReturnValue([{ label: "g1", itemIds: [] }]);
    mocks.limitOf.mockReturnValue(2);
    mocks.pageOf.mockReturnValue({
      items: ["x", "y"],
      totalCount: 7,
      truncated: true,
      nextCursor: "cursor-2",
    });

    const outcome = await evalReviewCommand(
      contextOf({ list: true, suite: "s", limit: "2", cursor: "cursor-1" }, { stdinIsTTY: false }),
    );

    expect(outcome.result).toMatchObject({
      items: ["x", "y"],
      totalCount: 7,
      truncated: true,
      nextCursor: "cursor-2",
      drafts,
    });
    expect(mocks.limitOf).toHaveBeenCalledWith("2");
    expect(mocks.reviewItemsOf).toHaveBeenCalledWith(
      expect.any(Array),
      expect.anything(),
      [{ label: "g1", itemIds: [] }],
      "s",
    );
    expect(mocks.pageOf).toHaveBeenCalledWith(["reviewed"], 2, "cursor-1");
  });

  it("has no cursor to give where the page is the last", async () => {
    const outcome = await evalReviewCommand(contextOf({ list: true }));

    expect("nextCursor" in (outcome.result as object)).toBe(false);
    expect(outcome.result).toMatchObject({
      items: page.items,
      totalCount: 1,
      truncated: false,
      drafts: [],
    });
    expect(mocks.limitOf).toHaveBeenCalledWith(undefined);
    expect(mocks.pageOf).toHaveBeenCalledWith(["reviewed"], 50, undefined);
  });
});
