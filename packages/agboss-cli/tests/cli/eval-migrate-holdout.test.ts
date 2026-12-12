/**
 * #1031 AC2, decisions 134 and 147, composed with #1468: end-to-end custodian workflow for
 * `agboss eval migrate-cases --holdout-only` -> `agboss holdout rotate --replace` -> `agboss holdout verify`,
 * using real `ssh-keygen` keys, an isolated XDG_CONFIG_HOME, and `canarySweep` proving zero leakage of
 * hidden case names, inputs, expected values, or error messages.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleOfRecords, canarySweep } from "@agboss/core/internal";
import { afterAll, describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";
import { copyFolderBesideFixture } from "./eval-dataset-copy.js";
import type { Result } from "./eval-migrate-project.js";

const FIXTURE = new URL("../fixtures/cli/eval-dataset", import.meta.url).pathname;
const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
const SUITE = "data-eval-suite";
const CANARY = "CANARY-holdout-e2e-7b2f99";
const copies: string[] = [];

afterAll(() => {
  for (const dir of copies) rmSync(dir, { recursive: true, force: true });
});

function tracked(dir: string): string {
  copies.push(dir);
  return dir;
}

function tempDir(base: string, prefix: string): string {
  return tracked(mkdtempSync(join(base, prefix)));
}

const hiddenRecords = [
  { name: `alpha-${CANARY}`, turns: [{ input: { text: `Where is ${CANARY}?` } }] },
  { name: `beta-${CANARY}`, turns: [{ input: { text: "Keep as is" } }] },
  { name: `drop-${CANARY}`, turns: [{ input: { text: "Retire me" } }] },
];

async function custodianProject() {
  const dir = tracked(copyFolderBesideFixture(FIXTURE, "eval-holdout-copy-"));
  cpSync(FIXTURE, dir, { recursive: true });
  writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");

  const keysDir = tempDir(tmpdir(), "agboss-holdout-e2e-keys-");
  const makeKey = (name: string): string => {
    const file = join(keysDir, name);
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", file, "-C", name], {
      stdio: "pipe",
    });
    return file;
  };
  const alice = makeKey("alice");
  const custodian = makeKey("custodian");
  const store = tempDir(tmpdir(), "agboss-holdout-e2e-store-");
  const env = { XDG_CONFIG_HOME: tempDir(tmpdir(), "agboss-holdout-e2e-xdg-") };

  expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir, env)).code).toBe(
    0,
  );
  expect(
    (
      await agboss(
        [
          "signers",
          "add",
          "--key",
          alice,
          "--new-key",
          `${custodian}.pub`,
          "--id",
          "bob",
          "--role",
          "custodian",
        ],
        dir,
        env,
      )
    ).code,
  ).toBe(0);

  const seedCases = join(keysDir, "seed.jsonl");
  writeFileSync(seedCases, `${hiddenRecords.map((one) => JSON.stringify(one)).join("\n")}\n`);
  const published = await agboss(
    [
      "holdout",
      "rotate",
      "--suite",
      SUITE,
      "--cases",
      seedCases,
      "--key",
      custodian,
      "--holdout-store",
      store,
      "--json",
    ],
    dir,
    env,
    true,
  );
  expect(published.code, published.stderr).toBe(0);
  const reference = (envelope(published).result as { holdoutReference: string }).holdoutReference;

  // Pin holdoutReference on the @EvalSuite
  const suiteFile = join(dir, "eval-suites", "data.eval-suite.ts");
  writeFileSync(
    suiteFile,
    readFileSync(suiteFile, "utf8").replace(
      'name: "data-eval-suite",',
      `name: "data-eval-suite",\n  holdoutReference: ${JSON.stringify(reference)},`,
    ),
  );

  const application = join(dir, "eval-dataset.application.ts");
  return { dir, keysDir, store, custodian, env, reference, application };
}

describe.skipIf(!hasOpenSsh)(
  "#1031 AC2 + #1468: eval migrate-cases --holdout-only end to end",
  () => {
    it("migrates the pinned holdout dataset to a 0600 --out file with zero leakage, reports dropped cases by opaque id, refuses throws by class name only, and composes with holdout rotate --replace", async () => {
      const p = await custodianProject();
      const visibleBefore = readFileSync(join(p.dir, "eval-suites", "data.cases.jsonl"), "utf8");
      const signersBefore = readFileSync(join(p.dir, "signers.jsonl"), "utf8");

      // 1. Throwing transform reports strictly the error class name — zero CANARY leakage
      const throwingScript = join(p.keysDir, "throws.ts");
      writeFileSync(
        throwingScript,
        `export default (record: Record<string, any>) => {
        const e = new RangeError(JSON.stringify(record));
        e.name = String(record.name);
        throw e;
      };`,
      );
      const failed = await agboss(
        [
          "eval",
          "migrate-cases",
          "--suite",
          SUITE,
          "--holdout-only",
          "--transform",
          throwingScript,
          "--dry-run",
          "--holdout-store",
          p.store,
          "--application",
          p.application,
          "--json",
        ],
        p.dir,
        p.env,
      );
      expect(failed.code).toBe(2);
      expect(envelope(failed).error).toMatchObject({
        code: "eval.migration-invalid",
        message: `${SUITE}: the transform threw RangeError — see agboss help eval migrate-cases`,
      });
      expect(failed.stdout + failed.stderr).not.toContain(CANARY);

      // 2. Transform rewrites alpha, keeps beta, drops drop-CANARY (never silent: reported by opaque h-… id)
      const migrateScript = join(p.keysDir, "dto-v2.ts");
      writeFileSync(
        migrateScript,
        `export default (record: Record<string, any>) => {
        if (String(record.name).startsWith("drop-")) return null;
        if (String(record.name).startsWith("alpha-"))
          return { ...record, turns: [{ input: { text: "Migrated v2 question" } }], tags: ["v2"] };
        return record;
      };`,
      );

      const dry = await agboss(
        [
          "eval",
          "migrate-cases",
          "--suite",
          SUITE,
          "--holdout-only",
          "--transform",
          migrateScript,
          "--dry-run",
          "--holdout-store",
          p.store,
          "--application",
          p.application,
          "--json",
        ],
        p.dir,
        p.env,
      );
      expect(dry.code, dry.stderr).toBe(0);
      expect(dry.stdout + dry.stderr).not.toContain(CANARY);

      const outFile = join(p.keysDir, "migrated-holdout.jsonl");
      const migrated = await agboss(
        [
          "eval",
          "migrate-cases",
          "--suite",
          SUITE,
          "--holdout-only",
          "--transform",
          migrateScript,
          "--out",
          outFile,
          "--holdout-store",
          p.store,
          "--application",
          p.application,
          "--json",
        ],
        p.dir,
        p.env,
      );
      expect(migrated.code, migrated.stderr).toBe(0);
      expect(migrated.stdout + migrated.stderr).not.toContain(CANARY);
      expect(statSync(outFile).mode & 0o777).toBe(0o600);

      const result = envelope(migrated).result as Result;
      const madeBefore = bundleOfRecords(hiddenRecords);
      const ids =
        "bundle" in madeBefore
          ? Object.fromEntries(madeBefore.bundle.cases.map((one) => [one.name, one.id]))
          : {};
      expect(result.approvalsUntouched).toBe(true);
      expect(result.needsSignature).toBe(2);
      expect(result.cases).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            item: `case:${SUITE}/${ids[`alpha-${CANARY}`] ?? ""}`,
            change: "rewritten",
            fields: ["tags", "turns"],
            semantic: ["tags"],
            needsSignature: true,
          }),
          expect.objectContaining({
            item: `case:${SUITE}/${ids[`drop-${CANARY}`] ?? ""}`,
            change: "dropped",
            fields: [],
            needsSignature: true,
          }),
        ]),
      );

      // Visible dataset and signers registry in repo are completely untouched, and hold zero CANARY
      expect(readFileSync(join(p.dir, "eval-suites", "data.cases.jsonl"), "utf8")).toBe(
        visibleBefore,
      );
      expect(readFileSync(join(p.dir, "signers.jsonl"), "utf8")).toBe(signersBefore);
      expect(canarySweep([p.dir], [CANARY], p.dir)).toEqual([]);
      expect(canarySweep([join(p.store, "chain")], [CANARY], p.store)).toEqual([]);

      // 3. Custodian publishes & signs the migrated set via `agboss holdout rotate --replace`
      const rotated = await agboss(
        [
          "holdout",
          "rotate",
          "--suite",
          SUITE,
          "--cases",
          outFile,
          "--replace",
          "--key",
          p.custodian,
          "--holdout-store",
          p.store,
          "--json",
        ],
        p.dir,
        p.env,
        true,
      );
      expect(rotated.code, rotated.stderr).toBe(0);
      const nextRef = (envelope(rotated).result as { holdoutReference: string; cases: number })
        .holdoutReference;
      expect(envelope(rotated).result).toMatchObject({ suite: SUITE, cases: 2, seq: 1 });
      expect(nextRef).not.toBe(p.reference);

      // Both old (main) and new (PR) references verify cleanly in the chain
      const verified = await agboss(
        [
          "holdout",
          "verify",
          "--suite",
          SUITE,
          "--holdout-store",
          p.store,
          "--application",
          p.application,
          "--json",
        ],
        p.dir,
        p.env,
        false,
      );
      expect(verified.code, verified.stderr).toBe(0);
      expect(verified.stdout + verified.stderr).not.toContain(CANARY);
    }, 240_000);
  },
);
