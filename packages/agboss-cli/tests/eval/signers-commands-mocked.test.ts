/**
 * #1467 (ADR-0038): what `signers retire | revoke | require-hardware | list` do with what the trust store holds — the approvals a key
 * signed (which stay valid), a key that is none of the registry's, the record the hardware ratchet appends, the line of each signer.
 * The registry and the ledger are the test's own (a hardware key cannot be touched here, and a software one cannot be asked to
 * engage the ratchet); the signing and the files are the command's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";

const mocks = vi.hoisted(() => ({
  readTrust: vi.fn(),
  appendRecord: vi.fn(),
  heldSigner: vi.fn(),
  requireHuman: vi.fn(),
  signerOf: vi.fn(),
  publicKeyTextOf: vi.fn(),
  publicKeyOfLine: vi.fn(),
}));
vi.mock("../../src/eval/trust-store.js", () => ({ readTrust: mocks.readTrust }));
vi.mock("../../src/eval/signers-registry.js", () => ({
  appendRecord: mocks.appendRecord,
  heldSigner: mocks.heldSigner,
  requireHuman: mocks.requireHuman,
  signerOf: mocks.signerOf,
}));
vi.mock("../../src/eval/ssh-sign.js", () => ({ publicKeyTextOf: mocks.publicKeyTextOf }));
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  publicKeyOfLine: mocks.publicKeyOfLine,
  batchFingerprintOf: (batch: { id: string }) => batch.id,
  cutoffDigestOf: (ids: readonly string[]) => `cutoff[${ids.join(",")}]`,
}));

const commands = await import("../../src/eval/signers-cli.js");

const said: string[] = [];
const warned: string[] = [];
const contextOf = (values: Record<string, string>): CommandContext =>
  asFixture<CommandContext>({
    values,
    positionals: [],
    io: { cwd: "/p" },
    say: (text: string) => said.push(text),
    warn: (text: string) => warned.push(text),
  });

const batch = (id: string, signer: string) => ({ id, signer });
const key = (type: string, text: string, hardware = false) => ({
  type,
  blob: Buffer.from(text),
  fingerprint: `SHA256:${text}`,
  hardware,
});
const b64 = (text: string): string => Buffer.from(text).toString("base64");

beforeEach(() => {
  said.length = 0;
  warned.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.appendRecord.mockReturnValue({ record: { seq: 7 }, file: "/p/signers.jsonl" });
  mocks.publicKeyTextOf.mockImplementation((path: string) => `pub(${path})`);
  mocks.publicKeyOfLine.mockImplementation((line: string) => ({
    fingerprint: `FP(${line})`,
    type: "ssh-ed25519",
  }));
});

describe("signers retire", () => {
  it("pins what the key signed that verifies — only the batches its fingerprint signed — and says how many stay valid", async () => {
    mocks.heldSigner.mockReturnValue({
      id: "bob",
      publicKey: "ssh-ed25519 BOB",
      role: "approver",
      kind: "ssh-key",
    });
    mocks.readTrust.mockReturnValue({
      ledger: {
        batches: [
          batch("b1", "FP(ssh-ed25519 BOB)"),
          batch("b2", "other"),
          batch("b3", "FP(ssh-ed25519 BOB)"),
        ],
      },
    });

    const outcome = await commands.signersRetireCommand(contextOf({ key: "alice", id: "bob" }));

    expect(outcome).toEqual({ result: { retired: "bob", seq: 7 }, modified: ["/p/signers.jsonl"] });
    expect(said).toEqual(["bob retired (record 7); 2 approvals it signed stay valid"]);
    expect(mocks.requireHuman).toHaveBeenCalledWith(
      expect.anything(),
      "signers retire",
      "agboss signers retire --key alice --id bob",
    );
    expect(mocks.appendRecord).toHaveBeenCalledWith(expect.anything(), "signers retire", "alice", {
      op: "retire",
      signer: expect.objectContaining({ id: "bob" }),
      ledgerCutoffDigest: "cutoff[b1,b3]",
      timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
    });
  });

  it("counts no approval for a held key the analyzer cannot read, whatever the ledger holds or lacks", async () => {
    mocks.heldSigner.mockReturnValue({
      id: "bob",
      publicKey: "garbage",
      role: "approver",
      kind: "ssh-key",
    });
    mocks.publicKeyOfLine.mockReturnValue(undefined);

    for (const ledger of [undefined, { batches: [batch("b1", "FP(garbage)")] }]) {
      said.length = 0;
      mocks.readTrust.mockReturnValue({ ledger });

      await commands.signersRetireCommand(contextOf({ key: "alice", id: "bob" }));

      expect(said).toEqual(["bob retired (record 7); 0 approvals it signed stay valid"]);
    }
  });

  it("is a record with no approval in its cutoff where the ledger holds none", async () => {
    mocks.heldSigner.mockReturnValue({
      id: "bob",
      publicKey: "ssh-ed25519 BOB",
      role: "approver",
      kind: "ssh-key",
    });
    mocks.readTrust.mockReturnValue({ ledger: undefined });

    await commands.signersRetireCommand(contextOf({ key: "alice", id: "bob" }));

    expect(said).toEqual(["bob retired (record 7); 0 approvals it signed stay valid"]);
  });
});

describe("signers revoke", () => {
  it("pins what the key signed, and what each co-revoked key signed, beside the ids to reaffirm", async () => {
    const signers: Record<string, { id: string; publicKey: string; role: string; kind: string }> = {
      mallory: { id: "mallory", publicKey: "ssh-ed25519 M", role: "approver", kind: "ssh-key" },
      eve: { id: "eve", publicKey: "ssh-ed25519 E", role: "approver", kind: "ssh-key" },
    };
    mocks.heldSigner.mockImplementation((_context: unknown, id: string) => signers[id]);
    mocks.readTrust.mockReturnValue({
      ledger: {
        batches: [
          batch("m1", "FP(ssh-ed25519 M)"),
          batch("e1", "FP(ssh-ed25519 E)"),
          batch("e2", "FP(ssh-ed25519 E)"),
        ],
      },
    });

    const outcome = await commands.signersRevokeCommand(
      contextOf({ key: "alice", id: "mallory", "co-revoke": "eve,,", reaffirm: "bob,carol" }),
    );

    expect(outcome).toEqual({
      result: { revoked: "mallory", seq: 7 },
      modified: ["/p/signers.jsonl"],
    });
    expect(said).toEqual([
      "mallory revoked (record 7): the approvals it signed that are still in force are stale until a live approver signs them again",
    ]);
    expect(mocks.appendRecord).toHaveBeenCalledWith(expect.anything(), "signers revoke", "alice", {
      op: "revoke",
      signer: signers.mallory,
      ledgerCutoffDigest: "cutoff[m1]",
      coRevoke: ["eve"],
      coRevokedCutoffs: { eve: "cutoff[e1,e2]" },
      reaffirm: ["bob", "carol"],
      timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
    });
    expect(mocks.requireHuman).toHaveBeenCalledWith(
      expect.anything(),
      "signers revoke",
      "agboss signers revoke --key alice --id mallory",
    );
  });

  it("keeps the lists out of the record when it is given none", async () => {
    mocks.heldSigner.mockReturnValue({
      id: "mallory",
      publicKey: "ssh-ed25519 M",
      role: "approver",
      kind: "ssh-key",
    });
    mocks.readTrust.mockReturnValue({ ledger: { batches: [] } });

    await commands.signersRevokeCommand(contextOf({ key: "alice", id: "mallory" }));

    const record = mocks.appendRecord.mock.calls[0]?.[3] as Record<string, unknown>;
    expect(Object.keys(record).sort()).toEqual(["ledgerCutoffDigest", "op", "signer", "timestamp"]);
  });
});

describe("signers require-hardware", () => {
  const held = (...signers: ReturnType<typeof signer>[]) =>
    new Map(signers.map((one) => [one.id, one]));
  const signer = (id: string, text: string) => ({ id, key: key("ssh-ed25519", text) });
  const asApprover = (text: string) => ({
    id: "",
    publicKey: `ssh-ed25519 ${b64(text)}`,
    role: "approver",
    kind: "ssh-key",
  });

  it("appends the ratchet signed by the holder of the key, pinning every approval that verifies, and says how many keep their level", async () => {
    mocks.signerOf.mockReturnValue(asApprover("hw"));
    mocks.readTrust.mockReturnValue({
      registry: { signers: held(signer("alice", "sw"), signer("hw-approver", "hw")) },
      ledger: { batches: [batch("b1", "x"), batch("b2", "y"), batch("b3", "z")] },
    });

    const outcome = await commands.signersRequireHardwareCommand(contextOf({ key: "hwkey" }));

    expect(outcome).toEqual({
      result: { requireHardware: true, seq: 7 },
      modified: ["/p/signers.jsonl"],
    });
    expect(said).toEqual([
      "hardware keys are required from record 7 on: 3 approvals before it keep their level",
    ]);
    expect(mocks.signerOf).toHaveBeenCalledWith("", "pub(hwkey)", "approver");
    expect(mocks.requireHuman).toHaveBeenCalledWith(
      expect.anything(),
      "signers require-hardware",
      "agboss signers require-hardware --key hwkey",
    );
    expect(mocks.appendRecord).toHaveBeenCalledWith(
      expect.anything(),
      "signers require-hardware",
      "hwkey",
      {
        op: "require-hardware",
        signer: { ...asApprover("hw"), id: "hw-approver" },
        ledgerCutoffDigest: "cutoff[b1,b2,b3]",
        timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
      },
    );
  });

  it("refuses a key the registry does not hold, a registry that is none, and appends nothing", async () => {
    mocks.signerOf.mockReturnValue(asApprover("stranger"));
    for (const registry of [{ signers: held(signer("alice", "sw")) }, undefined]) {
      mocks.readTrust.mockReturnValue({ registry, ledger: undefined });

      await expect(
        commands.signersRequireHardwareCommand(contextOf({ key: "k" })),
      ).rejects.toMatchObject({
        kind: "usage",
        code: "usage.option-value",
        message: "the key is no signer of the registry — see agboss help signers require-hardware",
      });
    }
    expect(mocks.appendRecord).not.toHaveBeenCalled();
  });

  it("counts no approval where the ledger is none", async () => {
    mocks.signerOf.mockReturnValue(asApprover("hw"));
    mocks.readTrust.mockReturnValue({
      registry: { signers: held(signer("hw-approver", "hw")) },
      ledger: undefined,
    });

    await commands.signersRequireHardwareCommand(contextOf({ key: "hwkey" }));

    expect(said[0]).toContain(": 0 approvals before it keep their level");
  });
});

describe("signers list", () => {
  it("says each signer on a line, hardware keys marked, and each finding of the registry as a warning", async () => {
    mocks.readTrust.mockReturnValue({
      pin: { source: "env" },
      registry: {
        genesisHash: "g".repeat(64),
        findings: [{ message: "first finding" }, { message: "second finding" }],
        signers: new Map([
          [
            "alice",
            { id: "alice", role: "approver", status: "active", key: key("ssh-ed25519", "a") },
          ],
          [
            "hw",
            {
              id: "hw",
              role: "custodian",
              status: "retired",
              key: key("sk-ssh-ed25519", "h", true),
            },
          ],
        ]),
      },
    });

    const outcome = await commands.signersListCommand(contextOf({}));

    expect(said).toEqual([
      "alice  approver  active  SHA256:a",
      "hw  custodian  retired  SHA256:h  (hardware key)",
    ]);
    expect(warned).toEqual(["first finding", "second finding"]);
    expect(outcome).toEqual({
      result: {
        initialized: true,
        registryGenesisHash: "g".repeat(64),
        pin: "env",
        signers: [
          {
            id: "alice",
            role: "approver",
            status: "active",
            fingerprint: "SHA256:a",
            hardware: false,
          },
          {
            id: "hw",
            role: "custodian",
            status: "retired",
            fingerprint: "SHA256:h",
            hardware: true,
          },
        ],
        findings: [{ message: "first finding" }, { message: "second finding" }],
      },
    });
  });
});
