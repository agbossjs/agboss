/**
 * #1467 — `agboss signers` and `agboss eval review | approve | deprecate` end to end with real
 * `ssh-keygen` signatures from keys made for the test (never a real key). A project whose `gates.yaml`
 * says `signing: { mode: ssh-key }` signs with a software key; a hardware-key project refuses a shell with
 * no terminal, naming the command a person runs.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL("../../../agboss/tests/flow/fixtures/evals.fixture.ts", import.meta.url)
  .pathname;
const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;

function project(mode: string | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "agboss-signers-"));
  if (mode !== undefined) writeFileSync(join(dir, "gates.yaml"), `signing:\n  mode: ${mode}\n`);
  const key = (name: string): string => {
    execFileSync(
      "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-q", "-f", join(dir, name), "-C", name],
      { stdio: "pipe" },
    );
    return join(dir, name);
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

    // a key the registry does not hold writes nothing
    const stranger = key("stranger");
    const refused = await agboss(
      [
        "eval",
        "deprecate",
        "case:lookup-agent-eval-suite/looks-order-7-up",
        "--reason",
        "x",
        "--key",
        stranger,
        ...common,
      ],
      dir,
    );
    expect([refused.code, refused.stderr]).toEqual([2, expect.stringContaining("does not verify")]);
    expect(ledgerOf(dir)).toHaveLength(2);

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
        "--key",
        alice,
        ...common,
        "--json",
      ],
      dir,
    );
    expect(retire.code).toBe(0);
    expect(ledgerOf(dir)).toHaveLength(3);
    expect(ledgerOf(dir)[2]).toContain("covered elsewhere (superseded by looks-order-8-up)");
    // retired is a state of its own, and no longer waits
    const retired = await agboss(["eval", "review", "--list", ...common, "--json"], dir);
    expect(envelope(retired).result).toMatchObject({
      waiting: 0,
      states: { approved: 2, retired: 1 },
    });

    // alice's key is compromised: bob revokes it, reaffirming nobody (alice added bob: bob stays)
    const bad = await agboss(["signers", "revoke", "--key", bob, "--id", "alice"], dir);
    expect(bad.code).toBe(2);
    const revoke = await agboss(
      ["signers", "revoke", "--key", bob, "--id", "alice", "--reaffirm", "bob"],
      dir,
    );
    expect(revoke.code).toBe(0);
    const after = envelope(await agboss(["signers", "list", "--json"], dir)).result as {
      signers: { id: string; status: string }[];
    };
    expect(after.signers.map((one) => `${one.id}:${one.status}`)).toEqual([
      "alice:revoked",
      "bob:active",
    ]);
    // what alice signed and is still in force is stale: the project policy she signed at init and the retirement she signed
    const stale = await agboss(["eval", "review", "--list", ...common, "--json"], dir);
    expect(envelope(stale).result).toMatchObject({ states: { stale: 2 } });
  }, 180_000);
});
