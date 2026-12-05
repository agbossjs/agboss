import { vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { registryRecordHash } from "@agboss/core/internal";
import {
  TestLedger,
  TestRegistry,
  hardwareSigner,
  itemOf,
  must,
} from "../../../agboss/tests/trust/support.js";
import {
  staticDigestsOf,
  type StaticDigests,
} from "../../src/eval/source-digest/static-digests.js";
import { FILES, SUITE, TSCONFIG } from "../eval/source-digest-project.js";
import { agboss, envelope } from "./agboss.js";

/** A trusted checkout with a pull request's tree, and `gate check --pr` run over it (#1467). */

/** The line of a file that says the file ran. */
export const ranLine = (sentinel: string): string => `console.log(${JSON.stringify(sentinel)});`;

export interface Pr {
  readonly trusted: string;
  readonly pr: string;
  readonly sentinel: string;
  readonly env: NodeJS.ProcessEnv;
  readonly ledger: TestLedger;
  readonly alice: ReturnType<typeof hardwareSigner>;
}

export const write = (pr: string, path: string, text: string): void => {
  mkdirSync(dirname(join(pr, path)), { recursive: true });
  writeFileSync(join(pr, path), text);
};

/** A trusted checkout with the pull request's tree in `./pr`: a signed registry, and the suites' source digests signed by it. */
export function workspace(files: Readonly<Record<string, string>> = {}): Pr {
  const trusted = realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-pr-source-")));
  const pr = join(trusted, "pr");
  // what loading any of the tree's code would set: the gate runs in this process, so a load shows here
  const sentinel = `__agbossRan_${basename(trusted)}`;
  const all = {
    ...FILES,
    "tsconfig.json": TSCONFIG,
    "package.json": JSON.stringify({
      name: "desk",
      agboss: { application: "src/desk.application.ts" },
    }),
    "src/desk.application.ts": `${ranLine(sentinel)}\n`,
    // the suite file is in the declarative subset (a line that writes a sentinel would defer it): the application file is what would show a load
    "eval-suites/desk.eval-suite.ts": SUITE,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) write(pr, path, text);
  const alice = hardwareSigner("alice");
  const registry = new TestRegistry(alice);
  write(pr, "signers.jsonl", registry.text);
  const env = {
    AGBOSS_SIGNERS_ROOT: registry.genesisHash,
    AGBOSS_SIGNERS_CHECKPOINT: `0:${registryRecordHash(must(registry.records[0]))}`,
  };
  const ledger = new TestLedger(registry);
  return { trusted, pr, sentinel, env, ledger, alice };
}

/** What the analyzer says of the tree now: the digests an approval of today's source signs. */
export const digestsNow = (pr: string): StaticDigests =>
  staticDigestsOf({ root: pr, applicationFile: join(pr, "src", "desk.application.ts") });

/** Signs the source digest of every item the tree has now, then commits the tree. */
export function approve(workspace: Pr): void {
  const { items, dynamicSuites } = digestsNow(workspace.pr);
  const signed = [...items].map(([id, sourceDigest]) => itemOf(id, "x", [], { sourceDigest }));
  workspace.ledger.sign(workspace.alice, signed);
  for (const [suite, sourceDigest] of dynamicSuites)
    workspace.ledger.sign(workspace.alice, [itemOf(`case:${suite}/c`, "x", [], { sourceDigest })]);
  write(workspace.pr, "eval/approvals.jsonl", workspace.ledger.text);
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], {
      cwd: workspace.pr,
      stdio: "ignore",
    });
  };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
}

/** What `gate check --pr` said. */
export interface Checked {
  readonly code: number;
  readonly problems: { code: string; message: string; file: string }[];
  readonly checks: string[];
  /** The items `--pr` left to the protected gate: their code is outside the declarative subset (Decision 125). */
  readonly deferredItems: { itemId: string; code: string; reason: string }[];
  /** Whether any code of the tree ran. */
  readonly ran: boolean;
}

/** `gate check --pr`: its exit code and the problems it found. */
export async function check(workspace: Pr, extra: readonly string[] = []): Promise<Checked> {
  const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const call = await agboss(
    ["gate", "check", "pull-request", "--pr", "pr", "--json", ...extra],
    workspace.trusted,
    workspace.env,
  );
  const result = envelope(call).result as {
    problems?: { code: string; message: string; file: string }[];
    checks?: string[];
    deferredItems?: { itemId: string; code: string; reason: string }[];
  };
  const ran = spy.mock.calls.some((one) => one[0] === workspace.sentinel);
  spy.mockRestore();
  return {
    code: call.code,
    problems: result.problems ?? [],
    checks: result.checks ?? [],
    deferredItems: result.deferredItems ?? [],
    ran,
  };
}

export const found = (problems: readonly { code: string; message: string }[]): string[] =>
  problems.map((one) => `${one.code} ${/^(\S+)/.exec(one.message)?.[1] ?? ""}`).sort();

/** The suite file as the workspace wrote it, with its text changed. */
export const suiteOf = (_w: Pr, change: (text: string) => string): string => change(SUITE);
