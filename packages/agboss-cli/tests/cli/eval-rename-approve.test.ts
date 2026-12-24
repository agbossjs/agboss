/**
 * #1031 AC4, decision 134: a suite renamed in the source moves its signed items in ONE batch (`eval approve --rename`): a
 * `rename` record for each old item beside the new item's own record, nothing edited in the ledger; the old items end retired
 * and the new ones approved. A rename that carries a change of what is right with it is refused, and `eval migrate-cases
 * --rename` moves the suite's baseline and says that command. Real `ssh-keygen` signatures.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import { baselineOf, caseOf, sectionOf } from "../eval/baseline-fixtures.js";
import { agboss, envelope } from "./agboss.js";
import { hasOpenSsh, signedProject, SUITE, type Result } from "./eval-migrate-project.js";

const NEW = "renamed-eval-suite";

/** The project with its suite renamed in the source (the ledger still holds the old name's items). */
async function renamedProject() {
  const p = (await signedProject()).elsewhere();
  const file = join(p.dir, "eval-suites", "data.eval-suite.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace(`name: "${SUITE}"`, `name: "${NEW}"`));
  const approve = (...more: string[]) =>
    agboss(["eval", "approve", "--key", p.key, ...p.common, ...more, "--json"], p.dir, p.env);
  const ledger = (): { entries: Record<string, unknown>[] }[] =>
    p
      .read("eval", "approvals.jsonl")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { entries: Record<string, unknown>[] });
  return { ...p, approve, ledger };
}

describe.skipIf(!hasOpenSsh)("#1031: eval approve --rename", () => {
  it("signs the rename records beside the new items' own in one batch; the old items are retired, the new approved", async () => {
    const p = await renamedProject();
    const before = p.read("eval", "approvals.jsonl");
    const call = await p.approve("--rename", `${SUITE}=${NEW}`, "--reason", "suite renamed");
    expect(call.code, call.stderr).toBe(0);
    // append-only: the old lines are as they were, one batch more
    const text = p.read("eval", "approvals.jsonl");
    expect(text.startsWith(before)).toBe(true);
    const batches = p.ledger();
    const last = batches.at(-1)?.entries ?? [];
    const renames = last.filter((one) => one.changeKind === "rename");
    expect(renames.map((one) => [one.itemId, one.renamedTo]).sort()).toEqual([
      [`case:${SUITE}/data-order-7`, `case:${NEW}/data-order-7`],
      [`case:${SUITE}/data-order-7-again`, `case:${NEW}/data-order-7-again`],
      [`case:${SUITE}/inline-order-7`, `case:${NEW}/inline-order-7`],
      [`suite-policy:${SUITE}`, `suite-policy:${NEW}`],
    ]);
    for (const one of renames) expect(one.reason).toBe("suite renamed");
    const added = last.filter((one) => one.changeKind !== "rename").map((one) => one.itemId);
    expect(added).toEqual(
      expect.arrayContaining([`suite-policy:${NEW}`, `case:${NEW}/data-order-7`]),
    );
    // nothing waits any more
    const states = await p.states();
    expect(Object.keys(states)).toEqual([]);
  }, 240_000);

  it("needs --reason, an old item that is gone, and a new one nobody signed; a rename that changes what is right is refused", async () => {
    const p = await renamedProject();
    const rename = ["--rename", `${SUITE}=${NEW}`];
    const batchesBefore = p.ledger().length;
    expect((await p.approve(...rename)).code).toBe(2);
    expect((await p.approve("--rename", "nothing-here=" + NEW, "--reason", "x")).code).toBe(2);
    expect((await p.approve("--rename", `${SUITE}=nowhere-suite`, "--reason", "x")).code).toBe(2);
    // the cases move with the name AND one of them now expects another status: a change of what is right rides the rename
    const dataset = join(p.dir, "eval-suites", "data.cases.jsonl");
    writeFileSync(
      dataset,
      readFileSync(dataset, "utf8").replace(
        '{"name":"data-order-7"',
        '{"name":"data-order-7","expectedStatus":"failed"',
      ),
    );
    const call = await p.approve(...rename, "--reason", "x");
    expect(call.code).toBe(2);
    expect(call.stderr).toContain("part that says what is right");
    // nothing was signed
    expect(p.ledger().length).toBe(batchesBefore);
  }, 240_000);

  it("migrate-cases --rename moves the suite's baseline to the new name and says the command that signs the rest", async () => {
    const p = await renamedProject();
    const dir = join(p.dir, "eval-suites", "baselines");
    mkdirSync(dir, { recursive: true });
    const old = join(dir, `${SUITE}.baseline.json`);
    const base = baselineOf({
      full: sectionOf([caseOf("data-order-7", { tier: EvalTier.Full })], {
        surfaces: { [`suite-policy:${SUITE}`]: "p1" },
      }),
    });
    writeFileSync(old, `${JSON.stringify({ ...base, suite: SUITE }, null, 2)}\n`);
    const ledger = p.read("eval", "approvals.jsonl");
    const call = await p.migrate(undefined, "--suite", NEW, "--rename", `${SUITE}=${NEW}`);
    expect(call.code, call.stderr).toBe(0);
    const result = envelope(call).result as Result;
    expect(result.renames).toEqual([
      {
        from: SUITE,
        to: NEW,
        kind: "suite",
        files: [{ file: `eval-suites/baselines/${NEW}.baseline.json`, changes: 2 }],
        nextCommand: `agboss eval approve --key <your key> --rename '${SUITE}=${NEW}' --reason "<why>"`,
      },
    ]);
    const moved = JSON.parse(readFileSync(join(dir, `${NEW}.baseline.json`), "utf8")) as {
      suite: string;
      sections: { full: { surfaces: object } };
    };
    expect(moved.suite).toBe(NEW);
    expect(Object.keys(moved.sections.full.surfaces)).toEqual([`suite-policy:${NEW}`]);
    expect(() => readFileSync(old, "utf8")).toThrow();
    expect(p.read("eval", "approvals.jsonl")).toBe(ledger);
  }, 240_000);
});
