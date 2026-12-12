import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect } from "vitest";
import { agboss, envelope } from "./agboss.js";
import { copyFolderBesideFixture } from "./eval-dataset-copy.js";

/** A project for the migration tests (#1031): a copy of the casesFrom fixture whose cases a person signed (real ssh-keygen). */

const FIXTURE = new URL("../fixtures/cli/eval-dataset", import.meta.url).pathname;
export const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
export const SUITE = "data-eval-suite";
const copies: string[] = [];
afterAll(() => {
  for (const copy of copies) rmSync(copy, { recursive: true, force: true });
});

export interface Migrated {
  item: string;
  change: string;
  to?: string;
  fields: string[];
  before: string;
  after?: string;
  needsSignature: boolean;
  semantic?: string[];
}
export interface Result {
  dryRun: boolean;
  datasets: { dataset: string; records: number; unchanged: number; written: boolean }[];
  cases: Migrated[];
  inlineSuites: { suite: string; cases: number; nextCommand: string }[];
  renames: { from: string; to: string; kind: string; files: { file: string; changes: number }[] }[];
  needsSignature: number;
  approvalsUntouched: boolean;
}

/** The commands of a project directory: its keys, its pin, its way to run migrate-cases and read the states. */
function toolsOf(dir: string, key: string, env: NodeJS.ProcessEnv) {
  const application = join(dir, "eval-dataset.application.ts");
  const common = ["--application", application, "--project", dir];
  const script = (name: string, body: string): string => {
    const file = join(dir, `${name}.ts`);
    writeFileSync(file, body);
    return file;
  };
  const migrate = (transform: string | undefined, ...more: string[]) =>
    agboss(
      [
        "eval",
        "migrate-cases",
        ...(transform === undefined ? [] : ["--transform", transform]),
        ...common,
        ...more,
        "--json",
      ],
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
  return { dir, script, migrate, read, states, key, common, env };
}

/**
 * A project (a copy of the fixture beside it) whose cases a person signed, and the way to run the command in it. `elsewhere`
 * is the same project copied to another folder (the modules of a folder are loaded once per process, so a source that changes
 * after the first run is changed in a copy).
 */
export async function signedProject(): Promise<
  ReturnType<typeof toolsOf> & { elsewhere: () => ReturnType<typeof toolsOf> }
> {
  const dir = copyFolderBesideFixture(FIXTURE, "eval-dataset-copy-");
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
  const tools = toolsOf(dir, key, env);
  expect((await agboss(["signers", "init", "--key", key, "--id", "alice"], dir, env)).code).toBe(0);
  const first = await agboss(
    ["eval", "approve", "--key", key, "--reason", "first", ...tools.common, "--json"],
    dir,
    env,
  );
  expect(first.code, first.stderr).toBe(0);
  const elsewhere = (): ReturnType<typeof toolsOf> => {
    const copy = copyFolderBesideFixture(FIXTURE, "eval-dataset-copy-");
    copies.push(copy);
    cpSync(dir, copy, { recursive: true });
    return toolsOf(copy, key, env);
  };
  return { ...tools, elsewhere };
}
