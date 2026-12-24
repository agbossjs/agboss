/**
 * #1625 (review of #1810, R10) — `agboss test --fuzz | --chaos` with no test, on the repository's own example: an application with
 * a repository of its own on the framework's SQLite connection, and seventeen workflows.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Proved } from "../../src/test/prove.js";
import { runProofs } from "../../src/test/run-proofs.js";

const root = fileURLToPath(new URL("../../../../examples/flow-patterns/", import.meta.url));

/** The seed whose path of `credit-workflow` approves the order and charges the card. */
const SEED = 4;

async function proofsOf(flags: { readonly fuzz: boolean; readonly chaos: boolean }) {
  let said = "";
  const proved = await runProofs(
    {
      application: join(root, "src/flow-patterns.application.ts"),
      targets: "every",
      ...flags,
      seed: SEED,
    },
    {
      cwd: root,
      env: { PATH: process.env.PATH },
      timeoutMs: undefined,
      forward: (text) => (said += text),
    },
  );
  if (proved === undefined) throw new Error(`the proofs gave no answer: ${said}`);
  return proved;
}

/** Everything the proofs found, as text: what a message says of the storage is in it. */
const toldBy = ({ fuzz, chaos, failures }: Proved): string =>
  JSON.stringify([fuzz.map((run) => run.violations), chaos.map((run) => run.violations), failures]);

/** The database files of the example, a person's own runs' among them, each with when it was last written. */
function databases(): readonly string[] {
  const folder = join(root, ".agboss");
  try {
    return readdirSync(folder)
      .filter((file) => file.includes(".sqlite"))
      .map((file) => `${file} ${String(statSync(join(folder, file)).mtimeMs)}`);
  } catch {
    return [];
  }
}

const listed = (): number =>
  /workflows: \[([^\]]+)\]/u
    .exec(readFileSync(join(root, "src/flow-patterns.application.ts"), "utf8"))?.[1]
    ?.match(/\w+Workflow\b/gu)?.length ?? 0;

describe("the proofs of examples/flow-patterns", () => {
  it("R10: --fuzz runs every workflow; what it finds is never the application's storage", async () => {
    const before = databases();

    const proved = await proofsOf({ fuzz: true, chaos: false });

    // those listed, and the child workflow one of them launches
    expect(proved.fuzz).toHaveLength(listed() + 1);
    expect(proved.fuzz).toHaveLength(17);
    expect(proved.failures).toEqual([]);
    expect(toldBy(proved)).not.toMatch(/sqlite|database|config\./iu);
    const held = proved.fuzz
      .filter((run) => run.violations.length === 0)
      .map((run) => run.workflow);
    // the others meet limits of the generated answers: quorums, external tasks
    expect(held).toEqual(
      expect.arrayContaining([
        "offer-workflow",
        "credit-workflow",
        "review-workflow",
        "vendor-screening-workflow",
        "topic-research-workflow",
        "offsite-booking-workflow",
        "desk-workflow",
        "helpline-workflow",
        // their agents take a PDF and a CSV, a photo, a voice note: a generated file is one of those
        "invoice-workflow",
        "kyc-workflow",
        "audio-note-workflow",
      ]),
    );
    expect(databases()).toEqual(before);
  }, 170_000);

  it("R10: --chaos recovers the charge written in the project's own SQLite table; no other workflow fails on the storage", async () => {
    const before = databases();

    const proved = await proofsOf({ fuzz: false, chaos: true });

    const told = new Set([
      ...proved.chaos.map((run) => run.workflow),
      ...proved.failures.map((failure) => failure.test.replace(" --chaos", "")),
    ]);
    expect(told.size).toBe(17);
    expect(toldBy(proved)).not.toMatch(/sqlite|database|config\./iu);
    expect(proved.chaos.find((run) => run.workflow === "credit-workflow")).toMatchObject({
      seams: 1,
      scenarios: 1,
      violations: [],
    });
    expect(databases()).toEqual(before);
  }, 170_000);
});
