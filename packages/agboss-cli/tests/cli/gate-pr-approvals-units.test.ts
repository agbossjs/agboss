/**
 * #1466, #1467, decisions 39 and 93: where the gate holds a project to its approvals and what it says when a trust file or the
 * project's place moved — each rule on its own, over repositories made for it.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ChangeKind,
  LedgerCode,
  ledgerFinding,
  intentSurfaceOf,
  type IntentChange,
  type LedgerFinding,
  type VerifiedLedger,
} from "@agboss/core/internal";
import {
  intentFindingsOf,
  isApprovalGated,
  movedProjectProblems,
  trustProblems,
  unnamedBaseProblems,
  wordsOf,
} from "../../src/cli/check-approvals.js";
import type { CliIo, CommandContext } from "../../src/cli/context.js";
import type { GateDataTarget } from "../../src/cli/gate-check.js";
import { CliError } from "../../src/cli/errors.js";
import { DEFAULT_BASELINE_DIR } from "../../src/eval/baseline.js";
import { NEEDS_SIGNING } from "../../src/eval/approve-analysis.js";
import type { TrustState } from "../../src/eval/trust-store.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { branchNamedUndefined, repoOf } from "./gate-pr-repo.js";

const contextOf = (cwd: string, values: Record<string, string> = {}): CommandContext => ({
  command: "gate check",
  values,
  positionals: [],
  json: true,
  io: asFixture<CliIo>({ cwd, env: {} }),
  say: () => undefined,
  warn: () => undefined,
});

const PACKAGE = JSON.stringify({ agboss: { application: "src/app.ts" } });

/** A project at the top of a repository: its package.json names the application. */
const projectOf = (files: Record<string, string> = {}): string =>
  repoOf({ "package.json": PACKAGE, "src/app.ts": "", ...files });

const targetOf = (
  cwd: string,
  values: Record<string, string> = {},
  env: NodeJS.ProcessEnv = {},
): GateDataTarget =>
  asFixture<GateDataTarget>({
    context: contextOf(cwd, { application: join(cwd, "src/app.ts"), ...values }),
    env,
    applicationFile: join(cwd, "src/app.ts"),
    deferrals: [],
  });

describe("where the gate holds a project to its approvals", () => {
  it("nowhere, in a project that signs nothing, has no baseline and names no base", () => {
    const top = projectOf();

    expect(isApprovalGated(targetOf(top))).toBe(false);
    expect(isApprovalGated(targetOf(top, { base: "HEAD" }))).toBe(false);
  });

  it("where a signers' registry is on disk", () => {
    const top = projectOf();
    writeFileSync(join(top, "signers.jsonl"), "{}\n");

    expect(isApprovalGated(targetOf(top))).toBe(true);
  });

  it("where the environment pins a registry root: a root that is empty or not set pins nothing", () => {
    const top = projectOf();

    expect(isApprovalGated(targetOf(top, {}, { AGBOSS_SIGNERS_ROOT: "abc" }))).toBe(true);
    expect(isApprovalGated(targetOf(top, {}, { AGBOSS_SIGNERS_ROOT: "" }))).toBe(false);
    expect(isApprovalGated(targetOf(top, {}, { AGBOSS_SIGNERS_ROOT: undefined }))).toBe(false);
  });

  it("where a baseline is on disk, in the default folder or the one --baseline-dir names", () => {
    const top = projectOf();
    mkdirSync(join(top, DEFAULT_BASELINE_DIR), { recursive: true });
    writeFileSync(join(top, DEFAULT_BASELINE_DIR, "desk.baseline.json"), "{}");
    const other = projectOf();
    mkdirSync(join(other, "my-baselines"));
    writeFileSync(join(other, "my-baselines", "desk.baseline.json"), "{}");

    expect(isApprovalGated(targetOf(top))).toBe(true);
    expect(isApprovalGated(targetOf(other))).toBe(false);
    expect(isApprovalGated(targetOf(other, { "baseline-dir": "my-baselines" }))).toBe(true);
  });

  it("where the base branch has trust files, though this branch deleted them: deleting them fails the gate, it does not turn it off", () => {
    const top = projectOf({ "signers.jsonl": "{}\n" });
    rmSync(join(top, "signers.jsonl"));

    expect(isApprovalGated(targetOf(top, { base: "HEAD" }))).toBe(true);
    expect(isApprovalGated(targetOf(top))).toBe(false);
  });

  it("where the base branch keeps its trust files in a folder this branch's paths do not point at, though this branch has none", () => {
    const top = projectOf({ "other/signers.jsonl": "{}\n" });

    expect(isApprovalGated(targetOf(top, { base: "HEAD" }))).toBe(true);
    expect(isApprovalGated(targetOf(top))).toBe(false);
  });

  it("where the base branch holds the files a --ledger or --signers names, whatever their names", () => {
    const top = projectOf({ "custom/ledger.jsonl": "{}\n", "elsewhere/keys.jsonl": "{}\n" });

    expect(isApprovalGated(targetOf(top, { base: "HEAD", ledger: "custom/ledger.jsonl" }))).toBe(
      true,
    );
    expect(isApprovalGated(targetOf(top, { base: "HEAD", signers: "elsewhere/keys.jsonl" }))).toBe(
      true,
    );
    expect(isApprovalGated(targetOf(top, { ledger: "custom/ledger.jsonl" }))).toBe(false);
    expect(isApprovalGated(targetOf(top, { base: "HEAD", ledger: "custom/missing.jsonl" }))).toBe(
      false,
    );
  });

  it("is refused for a base that is no commit of the repository, by the command's own name", () => {
    const top = projectOf();

    let caught: unknown;
    try {
      isApprovalGated(targetOf(top, { base: "no-such-ref" }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CliError);
    expect((caught as CliError).code).toBe("usage.option-value");
    expect((caught as CliError).message).toBe(
      'option --base: no commit "no-such-ref" here — see agboss help gate check',
    );
  });
});

describe("a base branch that names no application", () => {
  const problem = (headRoot: string, own: string) => ({
    file: "package.json",
    code: "eval.application-moved",
    message: `cannot determine the base branch's project (it names no application) and the project root of this branch (${headRoot || "."}) is not the base's own project root (${own || "."}) nor the only place it keeps a registry or a ledger; refusing`,
  });
  const context = (cwd: string): CommandContext => contextOf(cwd);

  it("keeps no trust files: nothing is moved, wherever this branch's root is", () => {
    const top = repoOf({ "package.json": "{}" });

    expect(unnamedBaseProblems(context(top), "HEAD", "")).toEqual([]);
    expect(unnamedBaseProblems(context(top), "HEAD", "anywhere")).toEqual([]);
  });

  it("keeps its trust files in its own project root only: this branch's root has to be it", () => {
    const top = repoOf({ "package.json": "{}", "signers.jsonl": "{}" });

    expect(unnamedBaseProblems(context(top), "HEAD", "")).toEqual([]);
    expect(unnamedBaseProblems(context(top), "HEAD", "x")).toEqual([problem("x", "")]);
  });

  it("keeps them in several folders: this branch's root has to be the base's own project root", () => {
    const top = repoOf({
      "package.json": "{}",
      "signers.jsonl": "{}",
      "a/package.json": "{}",
      "a/signers.jsonl": "{}",
    });

    expect(unnamedBaseProblems(context(top), "HEAD", "")).toEqual([]);
    expect(unnamedBaseProblems(context(top), "HEAD", "a")).toEqual([problem("a", "")]);
    expect(unnamedBaseProblems(context(top), "HEAD", "b")).toEqual([problem("b", "")]);
  });

  it("keeps them in one folder that is not its own root: that folder is the one place to look, this branch's root is not", () => {
    const top = repoOf({ "package.json": "{}", "a/signers.jsonl": "{}" });

    expect(unnamedBaseProblems(context(top), "HEAD", "a")).toEqual([]);
    expect(unnamedBaseProblems(context(top), "HEAD", "")).toEqual([problem("", "")]);
  });

  it("is told from a folder below the top by the project it is in", () => {
    const top = repoOf({
      "package.json": "{}",
      "pkg/package.json": "{}",
      "pkg/sub/x.txt": "",
      "pkg/signers.jsonl": "{}",
      "other/signers.jsonl": "{}",
    });

    expect(unnamedBaseProblems(context(join(top, "pkg/sub")), "HEAD", "pkg")).toEqual([]);
    expect(unnamedBaseProblems(context(join(top, "pkg/sub")), "HEAD", "other")).toEqual([
      problem("other", "pkg"),
    ]);
  });
});

describe("a project that moved", () => {
  const moved = (baseApp: string, baseRoot: string, nowApp: string, nowRoot: string) => ({
    file: baseApp,
    code: "eval.application-moved",
    message: `the base branch's application is ${baseApp} (project ${baseRoot || "."}) and this branch's is ${nowApp} (project ${nowRoot || "."}): moving the application or the project root changes where the approvals are read, so it needs a person's review, not a signature of this branch`,
  });

  it("is nothing without a base to compare with", () => {
    const top = projectOf();

    expect(movedProjectProblems(contextOf(top), undefined, top, join(top, "elsewhere.ts"))).toEqual(
      [],
    );
  });

  it("is nothing where the application and the root are the base's", () => {
    const top = projectOf();

    expect(movedProjectProblems(contextOf(top), "HEAD", top, join(top, "src/app.ts"))).toEqual([]);
  });

  it("is a problem where the application is another file, naming both, with the top of the repository shown as a dot", () => {
    const top = projectOf();

    expect(movedProjectProblems(contextOf(top), "HEAD", top, join(top, "src/other.ts"))).toEqual([
      moved("src/app.ts", "", "src/other.ts", ""),
    ]);
  });

  it("is a problem where the project root is another folder, though the application is the same", () => {
    const top = projectOf({ "sub/x.txt": "" });

    expect(
      movedProjectProblems(contextOf(top), "HEAD", join(top, "sub"), join(top, "src/app.ts")),
    ).toEqual([moved("src/app.ts", "", "src/app.ts", "sub")]);
  });

  it("is a problem where the root is the top and the base's was a folder", () => {
    const top = repoOf({
      "package.json": JSON.stringify({ agboss: { application: "packages/a/src/app.ts" } }),
      "packages/a/package.json": "{}",
      "packages/a/src/app.ts": "",
    });

    expect(
      movedProjectProblems(contextOf(top), "HEAD", top, join(top, "packages/a/src/app.ts")),
    ).toEqual([moved("packages/a/src/app.ts", "packages/a", "packages/a/src/app.ts", "")]);
    expect(
      movedProjectProblems(
        contextOf(top),
        "HEAD",
        join(top, "packages/a"),
        join(top, "packages/a/src/app.ts"),
      ),
    ).toEqual([]);
  });

  it("is held to what the base keeps where the base names no application", () => {
    const top = repoOf({ "package.json": "{}", "signers.jsonl": "{}" });

    expect(movedProjectProblems(contextOf(top), "HEAD", top, join(top, "src/app.ts"))).toEqual([]);
    expect(
      movedProjectProblems(contextOf(top), "HEAD", join(top, "x"), join(top, "src/app.ts")),
    ).toHaveLength(1);
  });
});

describe("what the trust files say as problems", () => {
  const registryFinding = (message: string, severity: "error" | "warning" = "error") => ({
    code: "eval.registry-test",
    message: `[eval.registry-test] ${message}`,
    severity,
  });
  const trustOf = (parts: Partial<TrustState>): TrustState =>
    asFixture<TrustState>({
      registryText: "r1\n",
      ledgerText: "l1\n",
      registry: { findings: [] },
      ledger: { findings: [] },
      ...parts,
    });
  const pathsOf = (cwd: string) => ({
    signers: join(cwd, "signers.jsonl"),
    ledger: join(cwd, "eval", "approvals.jsonl"),
  });

  it("is that signing is not initialized, at the registry's place, where there is no registry", () => {
    const top = repoOf({ "README.md": "x" });

    expect(
      trustProblems(contextOf(top), undefined, pathsOf(top), trustOf({ registry: undefined }), []),
    ).toEqual([
      { file: "signers.jsonl", code: "eval.signing-not-initialized", message: NEEDS_SIGNING },
    ]);
    // a registry at the working directory itself is shown by its whole path
    expect(
      trustProblems(
        contextOf(top),
        undefined,
        { signers: top, ledger: join(top, "l.jsonl") },
        trustOf({ registry: undefined }),
        [],
      ),
    ).toEqual([{ file: top, code: "eval.signing-not-initialized", message: NEEDS_SIGNING }]);
  });

  it("are the errors of the registry and of the ledger, with what is said and not the code it is printed after; warnings are no problem", () => {
    const top = repoOf({ "README.md": "x" });
    const more: LedgerFinding[] = [
      ledgerFinding(LedgerCode.Unsigned, "case:s/a has no approval"),
      ledgerFinding(LedgerCode.Unsigned, "case:s/b has no approval", {}, "warning"),
    ];

    const registryFindings: object[] = [
      registryFinding("the registry is broken"),
      registryFinding("note", "warning"),
    ];
    const problems = trustProblems(
      contextOf(top),
      undefined,
      pathsOf(top),
      trustOf({
        registry: asFixture<TrustState["registry"]>({ findings: registryFindings }),
        ledger: asFixture<TrustState["ledger"]>({
          findings: [ledgerFinding(LedgerCode.Stale, "case:s/c changed")],
        }),
      }),
      more,
    );

    expect(problems).toEqual([
      { file: "signers.jsonl", code: "eval.registry-test", message: "the registry is broken" },
      {
        file: join("eval", "approvals.jsonl"),
        code: LedgerCode.Stale,
        message: "case:s/c changed",
      },
      {
        file: join("eval", "approvals.jsonl"),
        code: LedgerCode.Unsigned,
        message: "case:s/a has no approval",
      },
    ]);
  });

  it("is nothing for a ledger that was not read and findings that are none", () => {
    const top = repoOf({ "README.md": "x" });

    expect(
      trustProblems(contextOf(top), undefined, pathsOf(top), trustOf({ ledger: undefined }), []),
    ).toEqual([]);
  });

  it("holds the ledger to the base's: a batch the base has and this branch lacks, a branch only appends", () => {
    const base = '{"batchId":"b1"}\n';
    const top = repoOf({ "eval/approvals.jsonl": base, "signers.jsonl": "r1\n" });

    const problems = trustProblems(
      contextOf(top),
      "HEAD",
      pathsOf(top),
      trustOf({ ledgerText: '{"batchId":"b2"}\n', registryText: "r1\n" }),
      [],
    );

    expect(problems).toEqual([
      {
        file: join("eval", "approvals.jsonl"),
        code: LedgerCode.NotAppended,
        message:
          "the ledger of the base branch has batch b1, which this branch lacks: a branch only appends",
      },
    ]);
    expect(
      trustProblems(
        contextOf(top),
        "HEAD",
        pathsOf(top),
        trustOf({ ledgerText: `${base}{"batchId":"b2"}\n`, registryText: "r1\n" }),
        [],
      ),
    ).toEqual([]);
  });

  it("holds the registry to the base's: it is a chain a branch only extends", () => {
    const top = repoOf({ "eval/approvals.jsonl": "", "signers.jsonl": "r1\nr2\n" });

    const problems = trustProblems(
      contextOf(top),
      "HEAD",
      pathsOf(top),
      trustOf({ registryText: "r1\nrX\n", ledgerText: "" }),
      [],
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "signers.jsonl" });
    expect(problems[0]?.message).toContain("record 1 is missing or changed");
    expect(
      trustProblems(
        contextOf(top),
        "HEAD",
        pathsOf(top),
        trustOf({ registryText: "r1\nr2\nr3\n", ledgerText: "" }),
        [],
      ),
    ).toEqual([]);
    // the base's registry is not asked of a registry whose text is not known
    expect(
      trustProblems(
        contextOf(top),
        "HEAD",
        pathsOf(top),
        trustOf({ registryText: undefined, ledgerText: "" }),
        [],
      ),
    ).toEqual([]);
  });

  it("reads the base's files only with a base", () => {
    const top = repoOf({
      "eval/approvals.jsonl": '{"batchId":"b1"}\n',
      "signers.jsonl": "r1\nr2\n",
    });

    expect(
      trustProblems(
        contextOf(top),
        undefined,
        pathsOf(top),
        trustOf({ ledgerText: "", registryText: "other\n" }),
        [],
      ),
    ).toEqual([]);
  });
});

describe("a rule that reads the base branch only where one is named", () => {
  it("is not given a branch called undefined by a project that names none: the gate stays as it is", () => {
    const top = projectOf({ "signers.jsonl": "{}\n" });
    branchNamedUndefined(top);
    rmSync(join(top, "signers.jsonl"));

    expect(isApprovalGated(targetOf(top))).toBe(false);
    expect(movedProjectProblems(contextOf(top), undefined, top, join(top, "src/other.ts"))).toEqual(
      [],
    );
  });

  it("reads no base ledger or registry for a project that names none, whatever branches there are", () => {
    const top = repoOf({
      "eval/approvals.jsonl": '{"batchId":"b1"}\n',
      "signers.jsonl": "r1\nr2\n",
    });
    branchNamedUndefined(top);
    const trust = asFixture<TrustState>({
      registryText: "other\n",
      ledgerText: "",
      registry: { findings: [] },
      ledger: { findings: [] },
    });

    expect(
      trustProblems(
        contextOf(top),
        undefined,
        { signers: join(top, "signers.jsonl"), ledger: join(top, "eval", "approvals.jsonl") },
        trust,
        [],
      ),
    ).toEqual([]);
  });
});

describe("what the intent changes say", () => {
  const emptyLedger = asFixture<VerifiedLedger>({ batches: [], records: new Map(), findings: [] });
  const recordOf = (recordId: string, surfaceHash: string, previous: string[]) => ({
    entry: {
      recordId,
      itemId: "intent-change:w/i",
      itemKind: "intent-change",
      surfaceHash,
      previousRecordIds: previous,
      changeKind: ChangeKind.Calibration,
    },
    batch: { batchId: `batch-${recordId}` },
    signer: { status: "active" },
  });
  const files = {
    intents: new Map(),
    surfaces: [],
    files: new Map(),
    problems: [
      { file: "eval-suites/intent-changes/w/i.intent.yaml", reason: "is not YAML" },
      { file: "eval-suites/intent-changes/w/j.intent.yaml", reason: "has no statement" },
    ],
  };

  it("are the files that do not read, as findings, whether or not there is a ledger to check the rest against", () => {
    const unread = [
      ledgerFinding(
        LedgerCode.IntentInvalid,
        "eval-suites/intent-changes/w/i.intent.yaml is not YAML",
      ),
      ledgerFinding(
        LedgerCode.IntentInvalid,
        "eval-suites/intent-changes/w/j.intent.yaml has no statement",
      ),
    ];

    expect(intentFindingsOf(files, undefined)).toEqual(unread);
    expect(intentFindingsOf(files, emptyLedger)).toEqual(unread);
    expect(intentFindingsOf({ ...files, problems: [] }, undefined)).toEqual([]);
  });

  it("are, with a ledger, also what the intent rules find in it: a signed intent change signed again with other content", () => {
    const edited = asFixture<VerifiedLedger>({
      batches: [],
      findings: [],
      records: new Map([
        ["r1", recordOf("r1", "h1", [])],
        ["r2", recordOf("r2", "h2", ["r1"])],
      ]),
    });

    const found = intentFindingsOf(files, edited);

    expect(found.map((one) => one.code)).toEqual([
      LedgerCode.IntentInvalid,
      LedgerCode.IntentInvalid,
      LedgerCode.IntentEdited,
    ]);
    expect(intentFindingsOf({ ...files, problems: [] }, undefined)).toEqual([]);
  });
});

describe("enforces base nodes in gate check --pr (#1589)", () => {
  const intent: IntentChange = {
    id: "i",
    workflow: "w",
    statement: "s",
    scope: { cohorts: ["*"], nodes: ["node-a"] },
  };
  const hash = intentSurfaceOf(intent).hash;
  const files = {
    intents: new Map([["intent-change:w/i", { intent, hash }]]),
    surfaces: [],
    files: new Map(),
    problems: [],
  };
  const record = (
    recordId: string,
    itemId: string,
    more: Record<string, unknown>,
    batchAt: number,
  ) =>
    [
      recordId,
      {
        entry: {
          recordId,
          itemId,
          itemKind: itemId.split(":")[0],
          surfaceHash: "h",
          previousRecordIds: [],
          changeKind: ChangeKind.Structural,
          ...more,
        },
        batch: {
          batchId: `b${String(batchAt)}`,
          timestamp: new Date(Date.UTC(2026, 11, 14, 15, 0, batchAt)).toISOString(),
        },
        signer: { id: "a", status: "active" },
      },
    ] as const;
  /** The intent signed, a case of a suite approved before `0.1.4` (no nodes), the case rewritten under the intent. */
  const ledger = asFixture<VerifiedLedger>({
    batches: [{ batchId: "b0" }, { batchId: "b1" }, { batchId: "b2" }],
    findings: [],
    records: new Map([
      record("r0", "intent-change:w/i", { surfaceHash: hash }, 0),
      record("r1", "case:s/c", { parts: { expected: "e1" }, cohorts: ["*"] }, 1),
      record(
        "r2",
        "case:s/c",
        {
          parts: { expected: "e2" },
          cohorts: ["*"],
          previousRecordIds: ["r1"],
          changeKind: ChangeKind.Semantic,
          intentChangeId: "intent-change:w/i",
          // what the pull request says now: it is never what is checked
          nodes: ["node-a"],
        },
        2,
      ),
    ]),
  });
  const scoped = (fallback?: ReadonlyMap<string, readonly string[]>) =>
    intentFindingsOf(files, ledger, fallback).map((one) => one.code);

  it("reads the nodes of a record signed before 0.1.4 from what the base's source says, and fails closed without it", () => {
    expect(scoped(new Map([["suite-policy:s", ["node-a"]]]))).toEqual([]);
    expect(scoped(new Map([["suite-policy:s", ["node-b"]]]))).toEqual([LedgerCode.IntentScope]);
    expect(scoped(new Map())).toEqual([LedgerCode.IntentScope]);
    expect(scoped()).toEqual([LedgerCode.IntentScope]);
  });
});

describe("a finding without the code it is printed after", () => {
  it("is its words only; text that does not start with a bracketed code is left whole", () => {
    expect(wordsOf("[eval.approval-unsigned] case:s/a has no approval")).toBe(
      "case:s/a has no approval",
    );
    expect(wordsOf("[a] [b] two")).toBe("[b] two");
    expect(wordsOf("no code [x] here")).toBe("no code [x] here");
    expect(wordsOf("[nospace]rest")).toBe("[nospace]rest");
    expect(wordsOf("x [eval.y] z")).toBe("x [eval.y] z");
  });
});
