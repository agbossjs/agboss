/**
 * #1467 — `agboss signers` and `agboss eval review | approve | deprecate` end to end with real
 * `ssh-keygen` signatures from keys made for the test (never a real key). A project whose `gates.yaml`
 * says `signing: { mode: ssh-key }` signs with a software key; a hardware-key project refuses a shell with
 * no terminal, naming the command a person runs.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/signers/signers.application.ts", import.meta.url)
  .pathname;
const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;

function project(mode: string | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "agboss-signers-"));
  // the options the sources of the project's suites are read with (#1467): the project's own, never one above it
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  // the fixture's model is an alias, which a protected gate refuses without a reason (#1461)
  if (mode !== undefined)
    writeFileSync(
      join(dir, "gates.yaml"),
      `signing:\n  mode: ${mode}\nmodels:\n  allowUnpinnedAliases:\n    - { model: cli/desk, reason: a test model }\n`,
    );
  // the keys live beside the project: a key made later inside it would be a new file of its policy (#1466)
  const keys = mkdtempSync(join(tmpdir(), "agboss-signers-keys-"));
  const key = (name: string): string => {
    execFileSync(
      "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-q", "-f", join(keys, name), "-C", name],
      { stdio: "pipe" },
    );
    return join(keys, name);
  };
  return { dir, key };
}

const ledgerOf = (dir: string): string[] =>
  existsSync(join(dir, "eval", "approvals.jsonl"))
    ? readFileSync(join(dir, "eval", "approvals.jsonl"), "utf8")
        .trim()
        .split("\n")
    : [];

describe("a hardware-key project refuses where nobody can touch the key", () => {
  it("signers init, add and eval approve exit 2 with usage.human-touch-required and the command a person runs", async () => {
    const { dir } = project(undefined);
    for (const argv of [
      ["signers", "init", "--key", "/keys/me"],
      ["signers", "reset", "--key", "/keys/me", "--yes"],
      ["signers", "add", "--key", "/keys/me", "--new-key", "/keys/you", "--id", "you"],
    ]) {
      const call = await agboss([...argv, "--json"], dir);
      expect(call.code).toBe(2);
      expect(envelope(call)).toMatchObject({
        ok: false,
        error: { code: "usage.human-touch-required" },
      });
      expect(call.stdout).toContain("humanActionRequired");
      expect(call.stdout).toContain(`agboss ${argv.slice(0, 2).join(" ")}`);
    }
    expect(existsSync(join(dir, "signers.jsonl"))).toBe(false);
  });
});

describe.skipIf(!hasOpenSsh)("a software-key project signs end to end", () => {
  it("init signs gates.yaml; add, list, review, approve, deprecate and revoke keep the ledger honest", async () => {
    const { dir, key } = project("ssh-key");
    const alice = key("alice");
    const bob = key("bob");
    const common = [
      "--application",
      APPLICATION,
      "--project",
      dir,
      "--suite",
      "lookup-agent-eval-suite",
    ];

    const before = await agboss(["signers", "list", "--json"], dir);
    expect(envelope(before).result).toMatchObject({ initialized: false });

    const init = await agboss(["signers", "init", "--key", alice, "--id", "alice", "--json"], dir);
    expect([init.code, init.stderr.includes("one approver")]).toEqual([0, true]);
    const genesis = (envelope(init).result as { registryGenesisHash: string }).registryGenesisHash;
    expect(genesis).toMatch(/^[0-9a-f]{64}$/);
    // gates.yaml was signed at once: one batch of the project policy
    expect(ledgerOf(dir)).toHaveLength(1);
    expect((await agboss(["signers", "init", "--key", alice], dir)).code).toBe(4);

    const add = await agboss(
      ["signers", "add", "--key", alice, "--new-key", `${bob}.pub`, "--id", "bob"],
      dir,
    );
    expect(add.code).toBe(0);
    const list = envelope(await agboss(["signers", "list", "--json"], dir)).result as {
      signers: { id: string; status: string }[];
    };
    expect(list.signers.map((one) => `${one.id}:${one.status}`)).toEqual([
      "alice:active",
      "bob:active",
    ]);

    // review: the suite's policy and its case wait; the project policy is already signed
    // bare, with no terminal: refused at once (a person reviews in a terminal; --list is the read-only view)
    const bare = await agboss(["eval", "review", ...common, "--json"], dir);
    expect([bare.code, envelope(bare).error]).toEqual([
      2,
      expect.objectContaining({ code: "usage.tty-required" }),
    ]);
    const review = await agboss(["eval", "review", "--list", ...common, "--json"], dir);
    expect(review.code).toBe(0);
    expect(envelope(review).result).toMatchObject({
      waiting: 2,
      signingInitialized: true,
      states: { draft: 2, approved: 1, stale: 0, retired: 0 },
      totalCount: 2,
      truncated: false,
      items: [
        {
          itemId: "case:lookup-agent-eval-suite/looks-order-7-up",
          state: "draft",
          since: null,
          changed: ["(new)"],
        },
        { itemId: "suite-policy:lookup-agent-eval-suite", state: "draft" },
      ],
    });
    // a page of one, then the cursor continues after it
    const first = await agboss(
      ["eval", "review", "--list", "--limit", "1", ...common, "--json"],
      dir,
    );
    const cursor = (envelope(first).result as { nextCursor: string }).nextCursor;
    expect(cursor).toBe("case:lookup-agent-eval-suite/looks-order-7-up");
    const second = await agboss(
      ["eval", "review", "--list", "--limit", "1", "--cursor", cursor, ...common, "--json"],
      dir,
    );
    expect(envelope(second).result).toMatchObject({
      items: [{ itemId: "suite-policy:lookup-agent-eval-suite" }],
      truncated: false,
    });

    // a name no item has is refused, nothing signed (never a silent skip)
    // (--case repeats, and each is a comma list too)
    const nobody = await agboss(
      ["eval", "approve", ...common, "--key", bob, "--case", "no-such-case", "--case", "x,y"],
      dir,
    );
    expect([nobody.code, nobody.stderr]).toEqual([
      2,
      expect.stringContaining(
        "no such item: case:lookup-agent-eval-suite/no-such-case, case:lookup-agent-eval-suite/x, case:lookup-agent-eval-suite/y",
      ),
    ]);
    // a tag no case carries is refused the same way
    const untagged = await agboss(
      ["eval", "deprecate", ...common, "--key", bob, "--reason", "x", "--tag", "refund"],
      dir,
    );
    expect([untagged.code, untagged.stderr]).toEqual([
      2,
      expect.stringContaining("no case carries the tag tag:refund"),
    ]);
    expect(ledgerOf(dir)).toHaveLength(1);

    // approve with bob's key: one batch, two items
    const approve = await agboss(
      ["eval", "approve", ...common, "--key", bob, "--reason", "first approval", "--json"],
      dir,
    );
    expect(approve.code).toBe(0);
    expect(envelope(approve).result).toMatchObject({ signed: 2 });
    expect(ledgerOf(dir)).toHaveLength(2);
    expect(
      envelope(await agboss(["eval", "review", "--list", ...common, "--json"], dir)).result,
    ).toMatchObject({ waiting: 0, items: [] });

    // retiring a case is a change of what is right (#1449): it needs an approved intent change that covers it
    const intentDir = join(dir, "eval-suites", "intent-changes", "lookup");
    mkdirSync(intentDir, { recursive: true });
    writeFileSync(
      join(intentDir, "retire-order-7.intent.yaml"),
      "id: retire-order-7\nworkflow: lookup\nstatement: order 7 lookups are covered by order 8\nscope:\n  cohorts: ['*']\n",
    );
    const intentApproval = await agboss(
      [
        "eval",
        "approve",
        ...common,
        "--key",
        bob,
        "--item",
        "intent-change:lookup/retire-order-7",
        "--json",
      ],
      dir,
    );
    expect(intentApproval.code).toBe(0);
    expect(ledgerOf(dir)).toHaveLength(3);
    const noIntent = await agboss(
      [
        "eval",
        "deprecate",
        "case:lookup-agent-eval-suite/looks-order-7-up",
        "--reason",
        "x",
        "--key",
        bob,
        ...common,
      ],
      dir,
    );
    expect([noIntent.code, noIntent.stderr]).toEqual([
      2,
      expect.stringContaining("change what is right"),
    ]);

    // a key the registry does not hold writes nothing
    const stranger = key("stranger");
    const refused = await agboss(
      [
        "eval",
        "deprecate",
        "case:lookup-agent-eval-suite/looks-order-7-up",
        "--reason",
        "x",
        "--intent",
        "lookup/retire-order-7",
        "--key",
        stranger,
        ...common,
      ],
      dir,
    );
    expect([refused.code, refused.stderr]).toEqual([2, expect.stringContaining("does not verify")]);
    expect(ledgerOf(dir)).toHaveLength(3);

    // retire the case on purpose, by its name in --suite
    const retire = await agboss(
      [
        "eval",
        "deprecate",
        "--case",
        "looks-order-7-up",
        "--superseded-by",
        "looks-order-8-up",
        "--reason",
        "covered elsewhere",
        "--intent",
        "lookup/retire-order-7",
        "--key",
        alice,
        ...common,
        "--json",
      ],
      dir,
    );
    expect(retire.code).toBe(0);
    expect(ledgerOf(dir)).toHaveLength(4);
    expect(ledgerOf(dir)[3]).toContain("covered elsewhere (superseded by looks-order-8-up)");
    expect(ledgerOf(dir)[3]).toContain('"intentChangeId":"intent-change:lookup/retire-order-7"');
    // retired is a state of its own, and no longer waits
    const retired = await agboss(["eval", "review", "--list", ...common, "--json"], dir);
    expect(envelope(retired).result).toMatchObject({
      waiting: 0,
      states: { approved: 3, retired: 1 },
    });

    // alice's key is compromised: bob revokes it, reaffirming nobody (alice added bob: bob stays)
    const bad = await agboss(["signers", "revoke", "--key", bob, "--id", "alice"], dir);
    expect(bad.code).toBe(2);
    const revoke = await agboss(
      ["signers", "revoke", "--key", bob, "--id", "alice", "--reaffirm", "bob"],
      dir,
    );
    expect(revoke.code).toBe(0);
    // the record pins what alice had signed, so a line her key signs after it is refused
    const records = readFileSync(join(dir, "signers.jsonl"), "utf8").trim().split("\n");
    expect(JSON.parse(records.at(-1) ?? "{}")).toMatchObject({
      op: "revoke",
      ledgerCutoffDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const after = envelope(await agboss(["signers", "list", "--json"], dir)).result as {
      signers: { id: string; status: string }[];
    };
    expect(after.signers.map((one) => `${one.id}:${one.status}`)).toEqual([
      "alice:revoked",
      "bob:active",
    ]);
    // the hardware ratchet needs a hardware key to sign it: a software one cannot engage it
    const hardware = await agboss(["signers", "require-hardware", "--key", bob], dir);
    expect(hardware.code).not.toBe(0);
    expect(existsSync(join(dir, "signers.jsonl"))).toBe(true);
    // what alice signed and is still in force is stale: the project policy she signed at init and the retirement she signed
    const stale = await agboss(["eval", "review", "--list", ...common, "--json"], dir);
    expect(envelope(stale).result).toMatchObject({ states: { stale: 2 } });

    // reset replaces the registry with a fresh genesis, clears old approvals, re-signs gates.yaml and overwrites the local pin
    const charlie = key("charlie");
    const unconfirmed = await agboss(
      ["signers", "reset", "--key", charlie, "--id", "charlie", "--json"],
      dir,
    );
    expect(unconfirmed.code).toBe(2);
    expect(envelope(unconfirmed)).toMatchObject({
      ok: false,
      error: { code: "usage.confirmation-required" },
    });
    expect(ledgerOf(dir)).toHaveLength(4);

    const reset = await agboss(
      ["signers", "reset", "--key", charlie, "--id", "charlie", "--yes", "--json"],
      dir,
    );
    expect(reset.code).toBe(0);
    expect(reset.stderr).toContain("AGBOSS_SIGNERS_ROOT=");
    expect(reset.stderr).toContain("AGBOSS_SIGNERS_CHECKPOINT=0:");
    expect(reset.stderr).toContain("agboss eval approve");
    const resetResult = envelope(reset).result as {
      registryGenesisHash: string;
      minimumSequence: number;
      minimumHead: string;
      signer: string;
      clearedLedger: boolean;
    };
    expect(resetResult.registryGenesisHash).toMatch(/^[0-9a-f]{64}$/);
    expect(resetResult.registryGenesisHash).not.toBe(genesis);
    expect(resetResult.minimumSequence).toBe(0);
    expect(resetResult.signer).toBe("charlie");
    expect(resetResult.clearedLedger).toBe(true);
    expect(readFileSync(join(dir, "signers.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(ledgerOf(dir)).toHaveLength(1);
    const afterReset = envelope(await agboss(["signers", "list", "--json"], dir)).result as {
      registryGenesisHash: string;
      signers: { id: string; status: string }[];
      findings: unknown[];
    };
    expect(afterReset.registryGenesisHash).toBe(resetResult.registryGenesisHash);
    expect(afterReset.signers.map((one) => `${one.id}:${one.status}`)).toEqual(["charlie:active"]);
    expect(afterReset.findings).toEqual([]);
  }, 180_000);
});

describe.skipIf(!hasOpenSsh)("agboss gate check holds the approvals (#1466, #1467)", () => {
  // an application whose suites all load: the gate reads every one of them
  const WHOLE = new URL("../fixtures/cli/eval-all/eval-all.application.ts", import.meta.url)
    .pathname;
  const gate = (dir: string, ...more: string[]) =>
    agboss(["gate", "check", "protected", "--application", WHOLE, "--project", dir, ...more], dir);

  it("says nothing to a project that signs nothing and has no baseline", async () => {
    const { dir } = project("ssh-key");
    const call = await gate(dir, "--json");
    expect(call.code).toBe(0);
    expect((envelope(call).result as { checks: string[] }).checks).not.toContain("approvals");
  });

  it("an item nobody signed is a notice until the project has a baseline, and an error (exit 7) after", async () => {
    const { dir, key } = project("ssh-key");
    const alice = key("alice");
    expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(0);
    const open = await gate(dir, "--json");
    expect(open.code).toBe(0);
    expect((envelope(open).result as { checks: string[] }).checks).toContain("approvals");
    mkdirSync(join(dir, "eval-suites", "baselines"), { recursive: true });
    writeFileSync(join(dir, "eval-suites", "baselines", "x.baseline.json"), "{}");
    const closed = await gate(dir, "--json");
    expect(closed.code).toBe(7);
    expect(closed.stdout).toContain("eval.approval-unsigned");
    // eval review reads the same baseline: its findings are errors now
    const review = await agboss(
      ["eval", "review", "--list", "--application", WHOLE, "--project", dir, "--json"],
      dir,
    );
    expect(review.code).toBe(0);
  }, 180_000);

  it("with --base, a ledger that lost a batch the base branch has fails the gate: a branch only appends", async () => {
    const { dir, key } = project("ssh-key");
    const alice = key("alice");
    expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(0);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd: dir,
        stdio: "pipe",
      });
    git("init", "-q", "-b", "main");
    git("add", "gates.yaml", "signers.jsonl", "eval");
    git("commit", "-q", "-m", "base");
    expect((await gate(dir, "--base", "HEAD", "--json")).code).toBe(0);
    writeFileSync(join(dir, "eval", "approvals.jsonl"), "");
    const call = await gate(dir, "--base", "HEAD", "--json");
    expect(call.code).toBe(7);
    expect(call.stdout).toContain("eval.ledger-not-appended");
    // a branch that deletes the registry does not turn the gate off: the base has one, so it fails
    writeFileSync(
      join(dir, "eval", "approvals.jsonl"),
      readFileSync(join(dir, "eval", "approvals.jsonl")),
    );
    git("checkout", "--", "eval");
    rmSync(join(dir, "signers.jsonl"));
    const deleted = await gate(dir, "--base", "HEAD", "--json");
    expect(deleted.code).toBe(7);
    expect(deleted.stdout).toContain("eval.signing-not-initialized");
    const bad = await gate(dir, "--base", "no-such-ref", "--json");
    expect(bad.code).toBe(2);
  }, 180_000);

  it("a registry that does not verify is a problem of the gate, with its own code", async () => {
    const { dir, key } = project("ssh-key");
    const alice = key("alice");
    expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(0);
    const text = readFileSync(join(dir, "signers.jsonl"), "utf8");
    writeFileSync(join(dir, "signers.jsonl"), text.replace('"seq":0', '"seq":3'));
    const call = await gate(dir, "--json");
    expect(call.code).toBe(7);
    expect(call.stdout).toContain("signers.");
  }, 180_000);
});
