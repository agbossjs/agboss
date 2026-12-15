/**
 * #864 / #1466 AC7 (decision 101): `agboss eval approve --baseline <suite> --until <date> --reason <text>` signs a waiver
 * of the suite's baseline with real `ssh-keygen` signatures from keys made for the test: the metrics of the baseline's
 * anchor are recorded as they stand, the waiver is in force until its date, and a newer one replaces it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import { baselineTextOf } from "../../src/eval/baseline-compact.js";
import { activeWaiversOf } from "../../src/eval/baseline-waivers.js";
import type { ApprovalLedgerEntry } from "@agboss/core/internal";
import { baselineOf, caseOf, metricsOf, sectionOf } from "../eval/baseline-fixtures.js";
import { agboss, envelope } from "./agboss.js";
import { writeProjectTsconfig } from "./project-tsconfig.js";

/**
 * A project of its own (#1653): its suite imports the framework as `@agboss/core/eval`, as a project's does, so the digest of its
 * source reads the suite, not the framework's ~1,400 sources a fixture under `packages/agboss` would reach by relative paths.
 */
const APPLICATION = new URL("../fixtures/cli/signers/signers.application.ts", import.meta.url)
  .pathname;
const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
const SUITE = "lookup-agent-eval-suite";
/** A date `days` from today, as `--until` takes it. */
const inDays = (days: number): string =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** The ledger as the waivers are read from it: every entry of every signed batch (the command verified each signature before it wrote one). */
function ledgerOf(dir: string) {
  const entries = readFileSync(join(dir, "eval", "approvals.jsonl"), "utf8")
    .trim()
    .split("\n")
    .flatMap((line) => (JSON.parse(line) as { entries: ApprovalLedgerEntry[] }).entries);
  const signer = { status: "active" } as const;
  const batch = { timestamp: new Date().toISOString() };
  return { records: new Map(entries.map((entry) => [entry.recordId, { entry, signer, batch }])) };
}

function project() {
  const dir = mkdtempSync(join(tmpdir(), "agboss-waiver-"));
  // the options the sources of the project's suites are read with (#1467): a trust digest stands on the project's tsconfig.json
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
  writeProjectTsconfig(dir);
  execFileSync(
    "ssh-keygen",
    ["-t", "ed25519", "-N", "", "-q", "-f", join(dir, "alice"), "-C", "a"],
    {
      stdio: "pipe",
    },
  );
  return { dir, key: join(dir, "alice") };
}

/** A baseline whose anchor is cheaper than the cases now measure: the waiver records the anchor. */
function writeBaseline(dir: string): void {
  const cases = [caseOf("a", { metrics: metricsOf({ usd: 3 }) })];
  const section = sectionOf(cases, { anchor: { a: metricsOf({ usd: 2, tokens: 50 }) } });
  mkdirSync(join(dir, "eval-suites", "baselines"), { recursive: true });
  writeFileSync(
    join(dir, "eval-suites", "baselines", `${SUITE}.baseline.json`),
    baselineTextOf({ ...baselineOf({ [EvalTier.Full]: section }), suite: SUITE }),
  );
}

describe.skipIf(!hasOpenSsh)("a waiver of a baseline is signed", () => {
  it("records the anchor's metrics, expires at --until, is replaced by the next one", async () => {
    const { dir, key } = project();
    const common = ["--application", APPLICATION, "--project", dir];
    expect((await agboss(["signers", "init", "--key", key, "--id", "alice"], dir)).code).toBe(0);
    writeBaseline(dir);

    const signed = await agboss(
      [
        "eval",
        "approve",
        "--baseline",
        SUITE,
        "--until",
        inDays(30),
        "--reason",
        "the model got dearer",
        "--key",
        key,
        ...common,
        "--json",
      ],
      dir,
    );

    expect(signed.code).toBe(0);
    expect(envelope(signed).result).toMatchObject({
      waiver: `baseline:${SUITE}`,
      expiresAt: `${inDays(30)}T00:00:00.000Z`,
      tier: "full",
      // the anchor's 2 dollars and 50 tokens over 2 executed runs, never the 3 the cases measure now
      preLooseningMetric: { cost: 4, tokens: 100, "pass-rate": 1, "retry-rate": 0 },
    });
    const ledger = ledgerOf(dir);
    const waivers = activeWaiversOf(ledger, SUITE, new Date());
    expect(waivers).toHaveLength(1);
    expect(waivers[0]?.preLooseningMetric).toMatchObject({ cost: 4 });
    expect(activeWaiversOf(ledger, SUITE, new Date(Date.now() + 400 * 86_400_000))).toEqual([]);
    expect(activeWaiversOf(ledger, "other-eval-suite", new Date())).toEqual([]);

    // a waiver is no orphan: the project's check does not turn red because of its record
    const review = await agboss(
      ["eval", "review", "--list", "--suite", SUITE, ...common, "--json"],
      dir,
    );
    expect(review.code).toBe(0);
    expect(review.stdout).not.toContain("approval-orphaned");

    // the next waiver replaces the one before: one head
    const again = await agboss(
      [
        "eval",
        "approve",
        "--baseline",
        SUITE,
        "--until",
        inDays(60),
        "--reason",
        "still dearer",
        "--key",
        key,
        ...common,
      ],
      dir,
    );
    expect(again.code).toBe(0);
    expect(activeWaiversOf(ledgerOf(dir), SUITE, new Date())).toHaveLength(1);
  });

  it("refuses a waiver that runs more than 90 days: a loosening is time-boxed", async () => {
    const { dir, key } = project();
    await agboss(["signers", "init", "--key", key, "--id", "alice"], dir);
    const call = await agboss(
      [
        "eval",
        "approve",
        "--baseline",
        SUITE,
        "--key",
        key,
        "--until",
        inDays(120),
        "--reason",
        "why",
        "--application",
        APPLICATION,
        "--project",
        dir,
      ],
      dir,
    );
    expect(call.code).toBe(2);
    expect(call.stderr).toContain("more than 90 days");
  });

  it("refuses a waiver with no reason, no date, a date gone by or no baseline: nothing is signed", async () => {
    const { dir, key } = project();
    const common = ["--application", APPLICATION, "--project", dir];
    await agboss(["signers", "init", "--key", key, "--id", "alice"], dir);
    const before = readFileSync(join(dir, "eval", "approvals.jsonl"), "utf8");
    const call = (...more: string[]) =>
      agboss(["eval", "approve", "--baseline", SUITE, "--key", key, ...more, ...common], dir);

    expect((await call("--until", inDays(30))).code).toBe(2); // no reason
    expect((await call("--reason", "why")).code).toBe(2); // no date
    expect((await call("--until", "2020-01-01", "--reason", "why")).stderr).toContain(
      "ahead of now",
    );
    expect((await call("--until", "someday", "--reason", "why")).code).toBe(2);
    const none = await call("--until", inDays(30), "--reason", "why");
    expect([none.code, none.stderr]).toEqual([2, expect.stringContaining("has no baseline")]);
    expect(readFileSync(join(dir, "eval", "approvals.jsonl"), "utf8")).toBe(before);
  });
});
