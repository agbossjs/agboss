/**
 * #1467, #870, #1449: `agboss eval approve` — which command a flag turns it into, what it signs and in which kind, what it shows a
 * person before a key is touched, and what it leaves behind. The analysis, the intent rules and the signature are given.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeKind, ItemState } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    analyse: vi.fn(),
    requireRegistry: vi.fn(),
    requireHuman: vi.fn(),
    signAndAppend: vi.fn(),
    semanticItemsOf: vi.fn(),
    approvedIntentOf: vi.fn(),
    requireCovered: vi.fn(),
    requireIntentFits: vi.fn(),
    itemsToSign: vi.fn(),
    renamePlanOf: vi.fn(),
    itemIdsOf: vi.fn(),
    groupChanges: vi.fn(),
    waitingOf: vi.fn(),
    approveJudgeFixturesCommand: vi.fn(),
    approveWaiverCommand: vi.fn(),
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
  requireRegistry: lazy("requireRegistry"),
  requireHuman: lazy("requireHuman"),
  signAndAppend: lazy("signAndAppend"),
  describeGroup: (group: { label: string }) => `group ${group.label}`,
}));
vi.mock("../../src/eval/approve-intent.js", () => ({
  semanticItemsOf: lazy("semanticItemsOf"),
  approvedIntentOf: lazy("approvedIntentOf"),
  requireCovered: lazy("requireCovered"),
  requireIntentFits: lazy("requireIntentFits"),
}));
vi.mock("../../src/eval/approve-items.js", () => ({ itemsToSign: lazy("itemsToSign") }));
vi.mock("../../src/eval/approve-rename.js", () => ({ renamePlanOf: lazy("renamePlanOf") }));
vi.mock("../../src/eval/item-flags.js", () => ({ itemIdsOf: lazy("itemIdsOf") }));
vi.mock("../../src/eval/judge-fixtures-cli.js", () => ({
  approveJudgeFixturesCommand: lazy("approveJudgeFixturesCommand"),
}));
vi.mock("../../src/eval/approve-waiver.js", () => ({
  approveWaiverCommand: lazy("approveWaiverCommand"),
}));

const { evalApproveCommand } = await import("../../src/eval/approve-cli.js");

const said: string[] = [];
const warned: string[] = [];
const contextOf = (values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "eval approve",
    values,
    positionals: [],
    io: { cwd: "/p", env: {} },
    say: (line: string) => said.push(line),
    warn: (line: string) => warned.push(line),
  });
const status = (itemId: string, state: ItemState) => ({ itemId, state, heads: [] });
const refusal = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (caught: unknown) => caught as CliError,
  );

const LEDGER = "/p/eval/approvals.jsonl";

describe("eval approve", () => {
  const registry = { registry: true };
  const trust = { mode: "hardware", paths: { ledger: LEDGER } };
  const analysisOf = (
    statuses: ReturnType<typeof status>[],
    mode = "hardware",
    intents: Map<string, unknown> = new Map(),
  ) =>
    asFixture({
      statuses,
      trust: { ...trust, mode },
      surfaces: new Map([["s", 1]]),
      cohorts: new Map(),
      nodes: new Map(),
      intentFiles: { intents },
    });

  beforeEach(() => {
    said.length = 0;
    warned.length = 0;
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.analyse.mockResolvedValue(analysisOf([status("case:s/a", ItemState.Stale)]));
    mocks.itemIdsOf.mockReturnValue(undefined);
    mocks.requireRegistry.mockReturnValue(registry);
    mocks.renamePlanOf.mockReturnValue(undefined);
    mocks.semanticItemsOf.mockReturnValue([]);
    mocks.approvedIntentOf.mockReturnValue(undefined);
    mocks.itemsToSign.mockReturnValue([{ itemId: "case:s/a" }]);
    mocks.groupChanges.mockReturnValue([{ label: "g1" }, { label: "g2" }]);
    mocks.waitingOf.mockReturnValue(["waiting"]);
    mocks.signAndAppend.mockReturnValue("batch-1");
  });

  it("says the blast radius of an intent change before the key is touched (#1589)", async () => {
    const intent = { id: "i", workflow: "w", statement: "s", scope: { cohorts: ["*"] } };
    mocks.analyse.mockResolvedValue(
      analysisOf(
        [status("intent-change:w/i", ItemState.Draft)],
        "hardware",
        new Map([["intent-change:w/i", { intent, hash: "h" }]]),
      ),
    );

    const outcome = await evalApproveCommand(contextOf());

    expect(said).toContain("blast radius of intent-change:w/i:");
    expect(said).toContain("  covers 0 case(s) in this project");
    expect(said.indexOf("blast radius of intent-change:w/i:")).toBeLessThan(
      said.findIndex((line) => line.startsWith("signed ")),
    );
    expect((outcome.result as { intentBlastRadius: unknown[] }).intentBlastRadius).toHaveLength(1);
  });

  it("becomes the signing of a judge's fixtures with --judge, and of a baseline's waiver with --baseline; the fixtures first", async () => {
    const context = contextOf({ judge: "j", baseline: "s" });
    mocks.approveJudgeFixturesCommand.mockResolvedValue({ result: "fixtures" });
    mocks.approveWaiverCommand.mockResolvedValue({ result: "waiver" });

    expect(await evalApproveCommand(context)).toEqual({ result: "fixtures" });
    expect(mocks.approveJudgeFixturesCommand).toHaveBeenCalledWith(context);
    expect(await evalApproveCommand(contextOf({ baseline: "s" }))).toEqual({ result: "waiver" });
    expect(mocks.approveWaiverCommand).toHaveBeenCalledTimes(1);
    expect(mocks.analyse).not.toHaveBeenCalled();
  });

  it("is refused for a --kind that is neither structural nor calibration, before anything is analysed", async () => {
    for (const kind of ["semantic", "", "Structural"]) {
      const error = await refusal(evalApproveCommand(contextOf({ kind })));

      expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
      expect(error?.message).toBe(
        "--kind is structural or calibration (a change of what is right is signed with --intent <workflow>/<id>, #1449) — see agboss help eval approve",
      );
    }
    expect(mocks.analyse).not.toHaveBeenCalled();
  });

  it("signs what waits, as structural unless it is told calibration, with the reason, and says what it signed and where", async () => {
    const outcome = await evalApproveCommand(contextOf({ reason: "first", key: "/k" }));
    await evalApproveCommand(contextOf({ kind: "calibration" }));

    expect(mocks.itemsToSign.mock.calls[0]?.[2]).toEqual({
      kind: ChangeKind.Structural,
      reason: "first",
      semanticIds: new Set(),
      intentChangeId: undefined,
    });
    expect(mocks.itemsToSign.mock.calls[1]?.[2]).toMatchObject({
      kind: ChangeKind.Calibration,
      reason: undefined,
    });
    expect(said.at(-1)).toBe(`signed 1 items in batch batch-1 → ${LEDGER}`);
    expect(outcome).toEqual({
      result: {
        signed: 1,
        batchId: "batch-1",
        groups: [{ label: "g1" }, { label: "g2" }],
        intentBlastRadius: [],
      },
      modified: [LEDGER],
    });
    const [context, found, usedRegistry, items, command] = mocks.signAndAppend.mock
      .calls[0] as unknown[];
    expect(context).toBeDefined();
    expect(found).toBeDefined();
    expect([usedRegistry, items, command]).toEqual([
      registry,
      [{ itemId: "case:s/a" }],
      "eval approve",
    ]);
  });

  it("asks the registry, and a person's touch with the command to hand over, naming the suite when one was asked for", async () => {
    mocks.itemIdsOf.mockReturnValue(["case:s/a"]);

    await evalApproveCommand(contextOf());
    await evalApproveCommand(contextOf({ suite: "desk" }));

    expect(mocks.requireRegistry).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "hardware" }),
      "eval approve",
    );
    expect(
      mocks.requireHuman.mock.calls.map((call) => [call[2] as unknown, call[3] as unknown]),
    ).toEqual([
      ["eval approve", "agboss eval approve --key <your hardware key>"],
      ["eval approve", "agboss eval approve --suite desk --key <your hardware key>"],
    ]);
    expect(mocks.itemIdsOf.mock.calls[0]?.[2]).toBe("eval approve");
  });

  it("signs only the items that wait and are not a removal: a draft, a stale or a forked one", async () => {
    mocks.analyse.mockResolvedValue(
      analysisOf([
        status("case:s/draft", ItemState.Draft),
        status("case:s/stale", ItemState.Stale),
        status("case:s/forked", ItemState.Forked),
        status("case:s/ok", ItemState.Approved),
        status("case:s/retired", ItemState.Retired),
        status("case:s/orphan", ItemState.Orphaned),
      ]),
    );

    await evalApproveCommand(contextOf());

    expect(
      (mocks.itemsToSign.mock.calls[0]?.[1] as { itemId: string }[]).map((one) => one.itemId),
    ).toEqual(["case:s/draft", "case:s/stale", "case:s/forked"]);
    expect(said[0]).toBe("you are signing 3 items:");
  });

  it("signs only the items --item names, and the ones a rename brings in with their new names", async () => {
    mocks.analyse.mockResolvedValue(
      analysisOf([
        status("case:s/a", ItemState.Stale),
        status("case:s/b", ItemState.Stale),
        status("case:s/new", ItemState.Draft),
        status("case:s/c", ItemState.Stale),
      ]),
    );
    mocks.itemIdsOf.mockReturnValue(["case:s/a"]);
    mocks.renamePlanOf.mockReturnValue({
      newIds: ["case:s/new"],
      entries: [{ itemId: "case:s/new" }],
      pairs: [],
    });

    await evalApproveCommand(contextOf());

    expect(
      (mocks.itemsToSign.mock.calls[0]?.[1] as { itemId: string }[]).map((one) => one.itemId),
    ).toEqual(["case:s/a", "case:s/new"]);
  });

  it("says that nothing waits, and signs nothing, where nothing does", async () => {
    mocks.analyse.mockResolvedValue(analysisOf([status("case:s/ok", ItemState.Approved)]));

    const outcome = await evalApproveCommand(contextOf());

    expect(said).toEqual(["nothing waits for a signature"]);
    expect(outcome).toEqual({ result: { signed: 0 } });
    expect(mocks.signAndAppend).not.toHaveBeenCalled();
    expect(mocks.requireRegistry).toHaveBeenCalledTimes(1);
  });

  it("goes on with only a rename to sign: the renames are items of the batch, told before the key is touched", async () => {
    mocks.analyse.mockResolvedValue(analysisOf([]));
    mocks.itemsToSign.mockReturnValue([]);
    mocks.renamePlanOf.mockReturnValue({
      newIds: [],
      entries: [{ itemId: "case:s/new" }, { itemId: "case:s/other" }],
      pairs: [
        ["case:s/old", "case:s/new"],
        ["case:t/old", "case:s/other"],
      ],
    });

    const outcome = await evalApproveCommand(contextOf());

    expect(said).toEqual([
      "you are signing 0 items:",
      "  group g1",
      "  group g2",
      "2 signed items are renamed, in the same batch:",
      "  case:s/old → case:s/new",
      "  case:t/old → case:s/other",
      "signed 2 items in batch batch-1 → /p/eval/approvals.jsonl",
    ]);
    expect(mocks.signAndAppend.mock.calls[0]?.[3]).toEqual([
      { itemId: "case:s/new" },
      { itemId: "case:s/other" },
    ]);
    expect(outcome.result).toMatchObject({ signed: 2 });
  });

  it("shows each distinct change once with its count before the key is touched, and warns of a key an agent can read", async () => {
    const order: string[] = [];
    const found = analysisOf([status("case:s/a", ItemState.Stale)], "ssh-key");
    mocks.analyse.mockResolvedValue(found);
    mocks.signAndAppend.mockImplementation(() => {
      order.push(...said);
      return "b";
    });

    await evalApproveCommand(contextOf());

    expect(order).toEqual(["you are signing 1 items:", "  group g1", "  group g2"]);
    expect(warned).toEqual([
      "a software key does not protect against an agent that can read it (signing mode ssh-key)",
    ]);
    expect(mocks.waitingOf).toHaveBeenCalledWith(
      [status("case:s/a", ItemState.Stale)],
      found.surfaces,
    );
    expect(mocks.groupChanges).toHaveBeenCalledWith(["waiting"]);
  });

  it("warns of nothing where a hardware key signs", async () => {
    await evalApproveCommand(contextOf());

    expect(warned).toEqual([]);
  });

  it("holds the chosen items to the intent changes of the project: each that changes what is right needs one, and one needs each", async () => {
    const semantic = [{ itemId: "case:s/a" }];
    const intent = {
      itemId: "intent-change:w/i",
      current: { intent: { statement: "orders move" } },
    };
    mocks.semanticItemsOf.mockReturnValue(semantic);
    mocks.approvedIntentOf.mockReturnValue(intent);
    const contextGiven = contextOf({ intent: "w/i" });

    await evalApproveCommand(contextGiven);

    const found = mocks.analyse.mock.results[0]?.value as Promise<{
      surfaces: unknown;
      cohorts: unknown;
      nodes: unknown;
    }>;
    const analysed = await found;
    expect(mocks.semanticItemsOf).toHaveBeenCalledWith(
      expect.anything(),
      analysed.surfaces,
      analysed.cohorts,
      analysed.nodes,
    );
    expect(mocks.approvedIntentOf).toHaveBeenCalledWith(contextGiven, analysed, "eval approve");
    expect(mocks.requireIntentFits).toHaveBeenCalledWith(
      expect.anything(),
      analysed,
      semantic,
      true,
    );
    expect(mocks.requireCovered).toHaveBeenCalledWith("eval approve", intent, semantic);
    expect(mocks.itemsToSign.mock.calls[0]?.[2]).toMatchObject({
      semanticIds: new Set(["case:s/a"]),
      intentChangeId: "intent-change:w/i",
    });
    expect(said).toContain("1 of them change what is right, under intent-change:w/i: orders move");
  });

  it("asks nothing of the scope, and says nothing of an intent change, where none was named", async () => {
    await evalApproveCommand(contextOf());

    expect(mocks.requireIntentFits).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      [],
      false,
    );
    expect(mocks.requireCovered).not.toHaveBeenCalled();
    expect(said.some((line) => line.includes("change what is right"))).toBe(false);
  });

  it("stops where the intent rules refuse, before anything is shown or signed", async () => {
    mocks.requireIntentFits.mockImplementation(() => {
      throw new CliError("usage", "eval.intent-required", "needs one");
    });

    await expect(evalApproveCommand(contextOf())).rejects.toMatchObject({
      code: "eval.intent-required",
    });

    expect(said).toEqual([]);
    expect(mocks.signAndAppend).not.toHaveBeenCalled();
  });
});
