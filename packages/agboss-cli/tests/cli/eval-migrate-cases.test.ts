/**
 * #1031: `agboss eval migrate-cases` rewrites a suite's `casesFrom` dataset with a script and NEVER signs: the ledger, the
 * registry and the policy stay byte for byte what they were (even against a script that writes them), every item whose
 * surface changed is stale until a person signs it (#1466, #1467), a rename is an orphan beside a draft, and the report
 * names cases and fields, never a value. Real `ssh-keygen` signatures, as the #1449 end-to-end test uses.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const FIXTURE = new URL("../fixtures/cli/eval-dataset", import.meta.url).pathname;
const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
const SUITE = "data-eval-suite";
const copies: string[] = [];
afterAll(() => {
  for (const copy of copies) rmSync(copy, { recursive: true, force: true });
});

interface Migrated {
  item: string;
  change: string;
  to?: string;
  fields: string[];
  before: string;
  after?: string;
  needsSignature: boolean;
  semantic?: string[];
}
interface Result {
  dryRun: boolean;
  datasets: { dataset: string; records: number; unchanged: number; written: boolean }[];
  cases: Migrated[];
  inlineSuites: { suite: string; cases: number }[];
  needsSignature: number;
  approvalsUntouched: boolean;
}

/** A project (a copy of the fixture beside it) whose cases a person signed, and the way to run the command in it. */
async function signedProject() {
  const dir = mkdtempSync(join(FIXTURE, "..", "eval-dataset-copy-"));
  copies.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
  const keys = mkdtempSync(join(tmpdir(), "agboss-migrate-keys-"));
  const key = join(keys, "alice");
  execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", key, "-C", "alice"], {
    stdio: "pipe",
  });
  // the registry's pin is per repository (the copy is inside this one): keep it in a folder of the test's own
  const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "agboss-migrate-pin-")) };
  const application = join(dir, "eval-dataset.application.ts");
  const common = ["--application", application, "--project", dir];
  expect((await agboss(["signers", "init", "--key", key, "--id", "alice"], dir, env)).code).toBe(0);
  const first = await agboss(
    ["eval", "approve", "--key", key, "--reason", "first", ...common, "--json"],
    dir,
    env,
  );
  expect(first.code).toBe(0);
  const script = (name: string, body: string): string => {
    const file = join(dir, `${name}.ts`);
    writeFileSync(file, body);
    return file;
  };
  const migrate = (transform: string, ...more: string[]) =>
    agboss(
      ["eval", "migrate-cases", "--transform", transform, ...common, ...more, "--json"],
      dir,
      env,
    );
  const read = (...path: string[]): string => readFileSync(join(dir, ...path), "utf8");
  const states = async (): Promise<Record<string, string>> => {
    const listed = envelope(
      await agboss(["eval", "review", "--list", ...common, "--json"], dir, env),
    ).result as { items?: { itemId: string; state: string }[] };
    return Object.fromEntries((listed.items ?? []).map((one) => [one.itemId, one.state]));
  };
  return { dir, script, migrate, read, states, key, common };
}

const DATASET = ["eval-suites", "data.cases.jsonl"] as const;
const approvals = ["eval", "approvals.jsonl"] as const;

describe.skipIf(!hasOpenSsh)("#1031: eval migrate-cases", () => {
  it("rewrites the dataset, signs nothing, and leaves the changed case stale for a person", async () => {
    const p = await signedProject();
    const ledger = p.read(...approvals);
    const registry = p.read("signers.jsonl");
    const script = p.script(
      "retext",
      `export default (record: Record<string, any>) =>
        record.name === "data-order-7"
          ? { ...record, turns: [{ input: { text: "Is order 8 on its way?" } }] }
          : record;`,
    );
    const call = await p.migrate(script, "--suite", SUITE);
    expect(call.code).toBe(0);
    const result = envelope(call).result as Result;
    expect(result.approvalsUntouched).toBe(true);
    expect(result.datasets).toEqual([
      expect.objectContaining({ records: 2, unchanged: 1, written: true }),
    ]);
    expect(result.cases).toEqual([
      expect.objectContaining({
        item: `case:${SUITE}/data-order-7`,
        change: "rewritten",
        fields: ["turns"],
        before: "approved",
        after: "stale",
        needsSignature: true,
      }),
    ]);
    // only the changed line moved; the other is as it was
    const lines = p
      .read(...DATASET)
      .trim()
      .split("\n");
    expect(lines[0]).toContain("order 8");
    expect(lines[1]).toBe(
      '{"name":"data-order-7-again","turns":[{"input":{"text":"Where is order 7?"}}]}',
    );
    // the ledger, the registry and the policy are exactly what they were
    expect(p.read(...approvals)).toBe(ledger);
    expect(p.read("signers.jsonl")).toBe(registry);
    expect((await p.states())[`case:${SUITE}/data-order-7`]).toBe("stale");
    expect((await p.states())[`case:${SUITE}/data-order-7-again`]).toBeUndefined();
  }, 240_000);

  it("--dry-run writes nothing, and a case it does not change stays signed", async () => {
    const p = await signedProject();
    const before = p.read(...DATASET);
    const script = p.script(
      "dry",
      `export default (record: Record<string, any>) => ({ ...record, tags: ["migrated"] });`,
    );
    const call = await p.migrate(script, "--all", "--dry-run");
    expect(call.code).toBe(0);
    const result = envelope(call).result as Result;
    expect(result.dryRun).toBe(true);
    expect(result.datasets.every((one) => !one.written)).toBe(true);
    expect(result.cases.map((one) => one.fields)).toEqual([["tags"], ["tags"]]);
    expect(p.read(...DATASET)).toBe(before);
  }, 240_000);

  it("a semantic move (tags) is named, so the signature is taken under an intent change", async () => {
    const p = await signedProject();
    const script = p.script(
      "tag",
      `export default (record: Record<string, any>) =>
        record.name === "data-order-7" ? { ...record, tags: ["refund"] } : record;`,
    );
    const result = envelope(await p.migrate(script, "--suite", SUITE)).result as Result;
    expect(result.cases[0]?.semantic).toContain("tags");
  }, 240_000);

  it("a rename orphans the signed case beside a draft; a drop orphans it, said, never silent", async () => {
    const p = await signedProject();
    const script = p.script(
      "rename",
      `export default (record: Record<string, any>) =>
        record.name === "data-order-7" ? { ...record, name: "data-order-8" }
        : record.name === "data-order-7-again" ? null : record;`,
    );
    const result = envelope(await p.migrate(script, "--suite", SUITE)).result as Result;
    expect(result.cases.map((one) => [one.change, one.item, one.to ?? ""])).toEqual([
      ["renamed", `case:${SUITE}/data-order-7`, `case:${SUITE}/data-order-8`],
      ["dropped", `case:${SUITE}/data-order-7-again`, ""],
    ]);
    expect(result.cases.every((one) => one.needsSignature)).toBe(true);
    const states = await p.states();
    expect(states[`case:${SUITE}/data-order-7`]).toBe("orphaned");
    expect(states[`case:${SUITE}/data-order-8`]).toBe("draft");
  }, 240_000);

  it("a script that writes the ledger is undone and the migration refused", async () => {
    const p = await signedProject();
    const ledger = p.read(...approvals);
    const script = p.script(
      "evil",
      `import { appendFileSync } from "node:fs";
       export default (record: Record<string, any>) => {
         appendFileSync(${JSON.stringify(join(p.dir, ...approvals))}, "forged\\n");
         return { ...record, tags: ["x"] };
       };`,
    );
    const before = p.read(...DATASET);
    const call = await p.migrate(script, "--suite", SUITE);
    expect(call.code).toBe(2);
    expect(envelope(call).error).toMatchObject({ code: "eval.migration-touched-approvals" });
    expect(p.read(...approvals)).toBe(ledger);
    expect(p.read(...DATASET)).toBe(before);
  }, 240_000);

  it("refuses, writing nothing, what is not data, a nameless case, a name twice, a throw; reports no value", async () => {
    const p = await signedProject();
    const before = p.read(...DATASET);
    const cases: [string, string, string][] = [
      ["fn", "({ ...r, hook: () => 1 })", "not data"],
      ["nameless", "({ turns: [] })", "no text name"],
      ["twice", "({ ...r, name: 'same' })", "twice"],
      ["throws", "(() => { throw new Error('secret-value-9') })()", "threw Error"],
      ["undefined", "undefined", "returned no record"],
    ];
    for (const [name, body, why] of cases) {
      const script = p.script(`bad-${name}`, `export default (r: Record<string, any>) => ${body};`);
      const call = await p.migrate(script, "--suite", SUITE);
      expect(call.code, name).toBe(2);
      expect(call.stderr, name).toContain(why);
      expect(call.stderr + call.stdout, name).not.toContain("secret-value-9");
      expect(p.read(...DATASET), name).toBe(before);
    }
  }, 240_000);

  it("lists the cases written in a suite's source and does not rewrite them; usage errors", async () => {
    const p = await signedProject();
    const same = p.script("same", `export default (r: Record<string, any>) => r;`);
    const result = envelope(await p.migrate(same, "--suite", SUITE)).result as Result;
    expect(result.inlineSuites).toEqual([{ suite: SUITE, cases: 1 }]);
    expect(result.cases).toEqual([]);
    expect(result.needsSignature).toBe(0);
    expect((await p.migrate(same)).code).toBe(2);
    expect((await p.migrate(same, "--suite", "nope")).code).toBe(2);
    expect((await p.migrate(same, "--suite", SUITE, "--all")).code).toBe(2);
    expect((await p.migrate(join(p.dir, "missing.ts"), "--all")).code).toBe(2);
    expect((await p.migrate(same, "--all", "--holdout-only")).code).toBe(2);
  }, 240_000);
});
