/**
 * #1467 (ADR-0038): `agboss signers init | add | retire | revoke | require-hardware | list`, in-process, with real `ssh-keygen`
 * keys made for the test — what each says, what it returns, what it writes, and what it refuses and in whose words.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { agboss, envelope, type AgbossCall } from "./agboss.js";

const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;

function project() {
  const dir = mkdtempSync(join(tmpdir(), "agboss-signers-life-"));
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
  const keys = mkdtempSync(join(tmpdir(), "agboss-signers-life-keys-"));
  const key = (name: string): string => {
    execFileSync(
      "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-q", "-f", join(keys, name), "-C", name],
      {
        stdio: "pipe",
      },
    );
    return join(keys, name);
  };
  // the pin of the registry goes to a config folder of the test, never the person's own
  const env = { XDG_CONFIG_HOME: join(keys, "config") };
  const text = (...argv: string[]): Promise<AgbossCall> => agboss(argv, dir, env);
  const run = (...argv: string[]): Promise<AgbossCall> => agboss([...argv, "--json"], dir, env);
  const registry = (): (Record<string, unknown> & { op: string; seq: number })[] =>
    readFileSync(join(dir, "signers.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown> & { op: string; seq: number });
  return { dir, key, run, text, registry };
}

const errorOf = (call: AgbossCall): { code: string; message: string } =>
  (envelope(call) as { error: { code: string; message: string } }).error;

describe.skipIf(!hasOpenSsh)("the registry's lifecycle", () => {
  it("init names the registry and the pin, warns of one approver, and signs gates.yaml", async () => {
    const { dir, key, text } = project();
    const alice = key("alice");

    const init = await text("signers", "init", "--key", alice, "--id", "alice");

    expect(init.code).toBe(0);
    expect(init.stdout).toContain(`registry → ${join(dir, "signers.jsonl")}\n`);
    expect(init.stdout).toMatch(
      /pinned locally \(.+\.json\); pin it in CI too: AGBOSS_SIGNERS_ROOT=[0-9a-f]{64} AGBOSS_SIGNERS_CHECKPOINT=0:[0-9a-f]{64}\n/u,
    );
    expect(init.stdout).toContain(
      `the project policy signed → ${join(dir, "eval", "approvals.jsonl")}\n`,
    );
    expect(init.stderr).toContain(
      "with one approver nobody could sign the recovery of a lost key: add a second with `agboss signers add`",
    );
  });

  it("init returns the root of the registry, who signed it and the files it made", async () => {
    const { dir, key, run } = project();
    const init = await run("signers", "init", "--key", key("alice"), "--id", "alice");

    const body = envelope(init) as {
      result: { registryGenesisHash: string; signer: string };
      created: string[];
    };
    expect(body.result.signer).toBe("alice");
    expect(body.result.registryGenesisHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(body.created).toEqual([
      join(dir, "signers.jsonl"),
      join(dir, "eval", "approvals.jsonl"),
    ]);
  });

  it("init names the first approver `approver` unless --id says otherwise, and writes a genesis record only", async () => {
    const { key, run, registry } = project();

    const init = await run("signers", "init", "--key", key("first"));

    expect((envelope(init) as { result: { signer: string } }).result.signer).toBe("approver");
    expect(registry().map((one) => [one.op, one.seq])).toEqual([["genesis", 0]]);
  });

  it("init without a key says how to name one; with a registry already there it refuses to replace it", async () => {
    const { dir, key, run } = project();

    const missing = await run("signers", "init");
    expect(errorOf(missing)).toMatchObject({ code: "usage.missing-argument" });
    expect(errorOf(missing).message).toContain(
      "--key <path> names the approver's key (its .pub beside it)",
    );

    const alice = key("alice");
    await run("signers", "init", "--key", alice);
    const again = await run("signers", "init", "--key", alice);
    expect(again.code).toBe(4);
    expect(errorOf(again)).toMatchObject({
      code: "signers.already-initialized",
      exitCode: 4,
      message: `${join(dir, "signers.jsonl")} exists: a registry is appended to (signers add), never replaced — to start over, a person runs agboss signers reset`,
    });
  });

  it("add names the signer, its role and the record; a role that is none, or a missing argument, says what is wanted", async () => {
    const { dir, key, run, text, registry } = project();
    const alice = key("alice");
    await run("signers", "init", "--key", alice, "--id", "alice");

    const add = await text(
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${key("bob")}.pub`,
      "--id",
      "bob",
    );
    expect(add.code).toBe(0);
    expect(add.stdout).toContain(
      `bob added as approver (record 1) → ${join(dir, "signers.jsonl")}`,
    );
    const custodian = await run(
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${key("carol")}.pub`,
      "--id",
      "carol",
      "--role",
      "custodian",
    );
    expect(envelope(custodian)).toMatchObject({
      result: { added: "carol", role: "custodian", seq: 2 },
      modified: [join(dir, "signers.jsonl")],
    });
    expect(registry().map((one) => one.op)).toEqual(["genesis", "add", "add"]);

    expect(registry()).toHaveLength(3);
  });

  it("refuses a key that is no Ed25519 or ECDSA key, as the new signer or as the one that signs, and a record the registry would not verify: nothing is written", async () => {
    const { dir, key, run, registry } = project();
    const alice = key("alice");
    await run("signers", "init", "--key", alice, "--id", "alice");
    const rsa = join(dir, "rsa");
    writeFileSync(`${rsa}.pub`, "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQC0 rsa\n");

    const badNew = await run(
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${rsa}.pub`,
      "--id",
      "rsa",
    );
    expect(errorOf(badNew)).toMatchObject({ code: "usage.option-value" });
    expect(errorOf(badNew).message).toBe(
      "rsa: the key is not an Ed25519 or ECDSA P-256 key — see agboss help signers",
    );
    const badSigning = await run(
      "signers",
      "add",
      "--key",
      rsa,
      "--new-key",
      `${key("bob")}.pub`,
      "--id",
      "bob",
    );
    expect(errorOf(badSigning)).toMatchObject({ code: "usage.option-value" });
    expect(errorOf(badSigning).message).toBe(
      "the signing key is not an Ed25519 or ECDSA P-256 key — see agboss help signers add",
    );
    const absent = await run(
      "signers",
      "add",
      "--key",
      join(dir, "no-such"),
      "--new-key",
      `${key("c")}.pub`,
      "--id",
      "c",
    );
    expect(errorOf(absent).message).toBe(
      `no public key at ${join(dir, "no-such")}.pub — --key names the key file; its .pub sits beside it`,
    );

    const carol = key("carol");
    await run(
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${carol}.pub`,
      "--id",
      "carol",
      "--role",
      "custodian",
    );
    const notApprover = await run(
      "signers",
      "add",
      "--key",
      carol,
      "--new-key",
      `${key("dave")}.pub`,
      "--id",
      "dave",
    );
    expect(errorOf(notApprover)).toMatchObject({ code: "usage.signing-rejected" });
    expect(errorOf(notApprover).message).toMatch(
      /^agboss signers add: the record does not verify \(.+\) — nothing was written$/u,
    );
    expect(registry().map((one) => one.op)).toEqual(["genesis", "add"]);
  });

  it("retire says how many approvals the key signed stay valid; an unknown signer or a missing argument is refused", async () => {
    const { key, run, text, registry } = project();
    const alice = key("alice");
    await run("signers", "init", "--key", alice, "--id", "alice");
    await run("signers", "add", "--key", alice, "--new-key", `${key("bob")}.pub`, "--id", "bob");
    await run(
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${key("carol")}.pub`,
      "--id",
      "carol",
    );

    const retire = await text("signers", "retire", "--key", alice, "--id", "bob");

    expect(retire.code).toBe(0);
    expect(
      envelope(await run("signers", "retire", "--key", alice, "--id", "carol")).result,
    ).toEqual({
      retired: "carol",
      seq: 4,
    });
    expect(retire.stdout).toContain("bob retired (record 3); 0 approvals it signed stay valid");
    expect(registry().map((one) => one.op)).toEqual(["genesis", "add", "add", "retire", "retire"]);

    const unknown = await run("signers", "retire", "--key", alice, "--id", "nobody");
    expect(errorOf(unknown)).toMatchObject({ code: "usage.option-value" });
    expect(errorOf(unknown).message).toBe(
      'no signer named "nobody" in the registry — see agboss help signers retire',
    );
  });

  it("revoke pins what the revoked key signed, with the co-revoked and the reaffirmed; the registry then holds it revoked", async () => {
    const { key, run, text, registry } = project();
    const alice = key("alice");
    const bob = key("bob");
    await run("signers", "init", "--key", alice, "--id", "alice");
    await run("signers", "add", "--key", alice, "--new-key", `${bob}.pub`, "--id", "bob");
    await run(
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${key("carol")}.pub`,
      "--id",
      "carol",
    );

    const revoke = await text(
      "signers",
      "revoke",
      "--key",
      bob,
      "--id",
      "alice",
      "--co-revoke",
      "carol,,",
      "--reaffirm",
      "bob",
    );

    expect(revoke.code).toBe(0);
    expect(revoke.stdout).toContain(
      "alice revoked (record 3): the approvals it signed that are still in force are stale until a live approver signs them again",
    );
    const record = registry().at(-1) ?? { op: "", seq: -1 };
    expect(record).toMatchObject({ op: "revoke", coRevoke: ["carol"], reaffirm: ["bob"] });
    expect(Object.keys(record.coRevokedCutoffs as object)).toEqual(["carol"]);
    const list = envelope(await run("signers", "list")).result as {
      signers: { id: string; status: string }[];
    };
    expect(list.signers.map((one) => `${one.id}:${one.status}`)).toEqual([
      "alice:revoked",
      "bob:active",
      "carol:revoked",
    ]);

    const plain = project();
    const p1 = plain.key("p1");
    await plain.run("signers", "init", "--key", p1, "--id", "p1");
    await plain.run(
      "signers",
      "add",
      "--key",
      p1,
      "--new-key",
      `${plain.key("p2")}.pub`,
      "--id",
      "p2",
    );
    const revoked = await plain.run("signers", "revoke", "--key", p1, "--id", "p2");
    expect(envelope(revoked).result).toEqual({ revoked: "p2", seq: 2 });
    const last = plain.registry().at(-1) ?? { op: "", seq: -1 };
    expect(last).toMatchObject({ op: "revoke" });
    expect(last).not.toHaveProperty("coRevoke");
    expect(last).not.toHaveProperty("reaffirm");
    expect(last).not.toHaveProperty("coRevokedCutoffs");
  });

  it("revoke of a signer or a co-revoked one that is none is refused, naming it", async () => {
    const { key, run } = project();
    const alice = key("alice");
    await run("signers", "init", "--key", alice, "--id", "alice");

    const unknown = await run("signers", "revoke", "--key", alice, "--id", "ghost");
    expect(errorOf(unknown).message).toBe(
      'no signer named "ghost" in the registry — see agboss help signers revoke',
    );
    const coUnknown = await run(
      "signers",
      "revoke",
      "--key",
      alice,
      "--id",
      "alice",
      "--co-revoke",
      "ghost",
    );
    expect(errorOf(coUnknown).message).toBe(
      'no signer named "ghost" in the registry — see agboss help signers revoke',
    );
  });

  it("require-hardware is refused for a key that is none, a missing key, and a software key: nothing is written", async () => {
    const { dir, key, run, registry } = project();
    const alice = key("alice");
    await run("signers", "init", "--key", alice, "--id", "alice");

    const missing = await run("signers", "require-hardware");
    expect(errorOf(missing).message).toBe(
      "--key <a hardware approver's key> — see agboss help signers require-hardware",
    );
    const stranger = await run("signers", "require-hardware", "--key", key("stranger"));
    expect(errorOf(stranger)).toMatchObject({ code: "usage.option-value" });
    expect(errorOf(stranger).message).toBe(
      "the key is no signer of the registry — see agboss help signers require-hardware",
    );
    const software = await run("signers", "require-hardware", "--key", alice);
    expect(software.code).not.toBe(0);
    expect(registry()).toHaveLength(1);
    expect(existsSync(join(dir, "signers.jsonl"))).toBe(true);
  });

  it("list says who may sign, each on a line, and what the registry says of itself; with none it says how to start", async () => {
    const { key, run, text, dir } = project();
    const empty = await text("signers", "list");
    expect((envelope(await run("signers", "list")) as { result: unknown }).result).toEqual({
      initialized: false,
      signers: [],
    });
    expect(empty.stdout).toContain(
      "signing is not initialized (no signers.jsonl): agboss signers init --key <path>",
    );

    const alice = key("alice");
    const init = await run("signers", "init", "--key", alice, "--id", "alice");
    await run(
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${key("bob")}.pub`,
      "--id",
      "bob",
      "--role",
      "attester",
    );
    const list = await text("signers", "list");
    const result = envelope(await run("signers", "list")).result as Record<string, unknown> & {
      signers: {
        id: string;
        role: string;
        status: string;
        fingerprint: string;
        hardware: boolean;
      }[];
    };

    expect(result).toMatchObject({
      initialized: true,
      registryGenesisHash: (envelope(init).result as { registryGenesisHash: string })
        .registryGenesisHash,
      pin: "local",
      findings: [],
    });
    expect(result.signers.map((one) => [one.id, one.role, one.status, one.hardware])).toEqual([
      ["alice", "approver", "active", false],
      ["bob", "attester", "active", false],
    ]);
    for (const one of result.signers) {
      expect(one.fingerprint).toMatch(/^SHA256:/u);
      expect(list.stdout).toContain(`${one.id}  ${one.role}  active  ${one.fingerprint}`);
    }
    expect(list.stdout).not.toContain("(hardware key)");
    expect(dir).toBeDefined();
  });

  it("each command that signs says what it wants of an argument it is handed empty, or a role it does not know", async () => {
    const commands = await import("../../src/eval/signers-cli.js");
    const context = (values: Record<string, string>) =>
      asFixture<CommandContext>({
        values,
        positionals: [],
        io: { cwd: tmpdir(), env: {}, stdinIsTTY: true },
      });
    const refused = async (run: Promise<unknown>) => {
      try {
        await run;
      } catch (error) {
        return error;
      }
      throw new Error("accepted");
    };
    const add = {
      key: "k",
      "new-key": "n",
      id: "i",
    };

    for (const values of [
      { ...add, key: "" },
      { ...add, "new-key": "" },
      { ...add, id: "" },
      { ...add, role: "nobody" },
    ])
      expect(await refused(commands.signersAddCommand(context(values)))).toMatchObject({
        kind: "usage",
        code: "usage.missing-argument",
        message:
          "--key <an approver's key> --new-key <the new key> --id <name> [--role approver|custodian|attester] — see agboss help signers add",
      });
    for (const values of [
      { key: "", id: "i" },
      { key: "k", id: "" },
    ]) {
      expect(await refused(commands.signersRetireCommand(context(values)))).toMatchObject({
        code: "usage.missing-argument",
        message:
          "--key <an approver's key> --id <name of the signer to retire> — see agboss help signers retire",
      });
      expect(await refused(commands.signersRevokeCommand(context(values)))).toMatchObject({
        code: "usage.missing-argument",
        message:
          "--key <an approver's key> --id <name of the signer to revoke> [--co-revoke <ids>] [--reaffirm <ids>] — see agboss help signers revoke",
      });
    }
    expect(
      await refused(commands.signersRequireHardwareCommand(context({ key: "" }))),
    ).toMatchObject({
      code: "usage.missing-argument",
      message: "--key <a hardware approver's key> — see agboss help signers require-hardware",
    });
  });

  it("signers with no subcommand the handler knows says which there are", async () => {
    const { handle } = await import("../../src/eval/signers-handle.js");
    const context = (positionals: string[]) =>
      asFixture<CommandContext>({ positionals, values: {}, io: { cwd: tmpdir() } });

    for (const positionals of [[], ["frobnicate"]])
      await expect(handle(context(positionals))).rejects.toMatchObject({
        kind: "usage",
        code: "usage.missing-argument",
        message:
          "expected agboss signers init | reset | add | retire | revoke | require-hardware | list | pin — see agboss help signers",
      });
  });
});

describe("a hardware-key project, where nobody can touch the key", () => {
  it.each([
    [["signers", "init", "--key", "/keys/me"], "init", "agboss signers init --key /keys/me"],
    [
      ["signers", "add", "--key", "/keys/me", "--new-key", "/keys/you", "--id", "you"],
      "add",
      "agboss signers add --key /keys/me --new-key /keys/you --id you",
    ],
    [
      ["signers", "retire", "--key", "/keys/me", "--id", "you"],
      "retire",
      "agboss signers retire --key /keys/me --id you",
    ],
    [
      ["signers", "revoke", "--key", "/keys/me", "--id", "you", "--reaffirm", "me"],
      "revoke",
      "agboss signers revoke --key /keys/me --id you",
    ],
    [
      ["signers", "require-hardware", "--key", "/keys/me"],
      "require-hardware",
      "agboss signers require-hardware --key /keys/me",
    ],
  ])("%j is refused with the command a person runs", async (argv, sub, next) => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-signers-hw-"));
    writeFileSync(join(dir, "tsconfig.json"), "{}");

    const call = await agboss([...argv, "--json"], dir, {
      XDG_CONFIG_HOME: join(dir, "..", "unused-config"),
    });

    expect(call.code).toBe(2);
    const error = errorOf(call);
    expect(error.code).toBe("usage.human-touch-required");
    expect(error.message).toBe(
      `this project requires a hardware key and nobody can touch one here (humanActionRequired). A person runs: ${next} — see agboss help signers ${sub}`,
    );
    expect(call.stdout).toContain(`"nextCommand": "${next}"`);
    expect(existsSync(join(dir, "signers.jsonl"))).toBe(false);
  });
});
