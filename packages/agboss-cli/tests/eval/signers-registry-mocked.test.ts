/**
 * #1467 (ADR-0038): what the `signers` commands share — the refusal where nobody can touch a hardware key, a signer made of a key,
 * the signer the registry holds, and the one signed record appended to the registry file: the chain is verified with the record in
 * it, and nothing is written when it does not verify. The trust store and the signing are the test's own; the file is real.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SignerRole } from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";

const mocks = vi.hoisted(() => ({
  readTrust: vi.fn(),
  signingModeOf: vi.fn(),
  trustPathsOf: vi.fn(),
  publicKeyTextOf: vi.fn(),
  signWithSshKeygen: vi.fn(),
  verifyRegistry: vi.fn(),
  nextRegistryPayload: vi.fn(),
  publicKeyOfLine: vi.fn(),
}));
vi.mock("../../src/eval/trust-store.js", () => ({
  readTrust: mocks.readTrust,
  signingModeOf: mocks.signingModeOf,
  trustPathsOf: mocks.trustPathsOf,
}));
vi.mock("../../src/eval/ssh-sign.js", () => ({
  publicKeyTextOf: mocks.publicKeyTextOf,
  signWithSshKeygen: mocks.signWithSshKeygen,
}));
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  verifyRegistry: mocks.verifyRegistry,
  nextRegistryPayload: mocks.nextRegistryPayload,
  publicKeyOfLine: mocks.publicKeyOfLine,
  genesisHashOf: (record: { seq: number }) => `genesis-of-${String(record.seq)}`,
  registryPayloadOf: (payload: { seq: number }) => `payload-${String(payload.seq)}`,
}));

const { appendRecord, heldSigner, requireHuman, signerOf } =
  await import("../../src/eval/signers-registry.js");

const dir = mkdtempSync(join(tmpdir(), "agboss-signers-registry-"));
const contextOf = (stdinIsTTY?: boolean): CommandContext =>
  asFixture<CommandContext>({
    values: {},
    io: { cwd: dir, env: { SIGNING: "env" }, ...(stdinIsTTY === undefined ? {} : { stdinIsTTY }) },
  });

let seq = 0;
const fileOf = (): string => {
  const file = join(dir, `t${String(seq++)}`, "nested", "signers.jsonl");
  mocks.trustPathsOf.mockReturnValue({ signers: file, ledger: "unused" });
  return file;
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.publicKeyTextOf.mockReturnValue("ssh-ed25519 KEYTEXT");
  mocks.publicKeyOfLine.mockReturnValue({
    fingerprint: "SHA256:signer",
    type: "ssh-ed25519",
    blob: Buffer.from("k"),
  });
  mocks.nextRegistryPayload.mockImplementation((previous: { seq: number } | undefined) => ({
    seq: (previous?.seq ?? -1) + 1,
  }));
  mocks.signWithSshKeygen.mockReturnValue("SIGNATURE");
  mocks.readTrust.mockReturnValue({ mode: "ssh-key", registryText: undefined });
  mocks.signingModeOf.mockReturnValue("none");
  mocks.verifyRegistry.mockReturnValue({ findings: [], records: [] });
});

describe("requireHuman", () => {
  const run = (mode: string, tty?: boolean) => {
    mocks.readTrust.mockReturnValue({ mode });
    requireHuman(contextOf(tty), "signers add", "agboss signers add --key k");
  };

  it("lets a project that needs no hardware key through, a terminal or not", () => {
    for (const mode of ["ssh-key", "none"])
      for (const tty of [undefined, false, true])
        expect(() => {
          run(mode, tty);
        }).not.toThrow();
  });

  it("lets a hardware-key project through at a terminal, and refuses it where there is none, with the command a person runs", () => {
    expect(() => {
      run("hardware", true);
    }).not.toThrow();
    for (const tty of [undefined, false])
      expect(() => {
        run("hardware", tty);
      }).toThrow(
        expect.objectContaining({
          kind: "usage",
          code: "usage.human-touch-required",
          message:
            "this project requires a hardware key and nobody can touch one here (humanActionRequired). A person runs: agboss signers add --key k — see agboss help signers add",
        }),
      );
  });
});

describe("signerOf and heldSigner", () => {
  it("make a signer of a key line: its type and key, the role it is given, an ssh key", () => {
    mocks.publicKeyOfLine.mockReturnValue({ type: "ssh-ed25519", blob: Buffer.from("hello") });

    expect(signerOf("bob", "ssh-ed25519 AAAA", SignerRole.Custodian)).toStrictEqual({
      id: "bob",
      publicKey: `ssh-ed25519 ${Buffer.from("hello").toString("base64")}`,
      role: "custodian",
      kind: "ssh-key",
    });
  });

  it("refuse a line that is no Ed25519 or ECDSA key, naming the signer", () => {
    mocks.publicKeyOfLine.mockReturnValue(undefined);

    expect(() => signerOf("bob", "ssh-rsa AAAA", SignerRole.Approver)).toThrow(
      expect.objectContaining({
        kind: "usage",
        code: "usage.option-value",
        message: "bob: the key is not an Ed25519 or ECDSA P-256 key — see agboss help signers",
      }),
    );
  });

  it("hold the signer the registry has: its key as a line, its role", () => {
    const signers = new Map([
      ["bob", { role: "attester", key: { type: "ssh-ed25519", blob: Buffer.from("bob-key") } }],
    ]);
    mocks.readTrust.mockReturnValue({ registry: { signers } });

    expect(heldSigner(contextOf(), "bob", "signers retire")).toStrictEqual({
      id: "bob",
      publicKey: `ssh-ed25519 ${Buffer.from("bob-key").toString("base64")}`,
      role: "attester",
      kind: "ssh-key",
    });
  });

  it("refuse a signer the registry does not hold, and a project with no registry", () => {
    for (const registry of [{ signers: new Map() }, undefined]) {
      mocks.readTrust.mockReturnValue({ registry });

      expect(() => heldSigner(contextOf(), "ghost", "signers retire")).toThrow(
        expect.objectContaining({
          kind: "usage",
          code: "usage.option-value",
          message: 'no signer named "ghost" in the registry — see agboss help signers retire',
        }),
      );
    }
  });
});

describe("appendRecord", () => {
  const record = (over: object = {}) => ({ op: "add", ...over }) as never;

  it("signs the next record, writes the chain with it one record a line and a final newline, and says where", () => {
    const file = fileOf();
    const existing = [
      { seq: 0, op: "genesis" },
      { seq: 1, op: "add" },
    ];
    mocks.readTrust.mockReturnValue({ mode: "ssh-key", registryText: "existing text" });
    mocks.verifyRegistry.mockImplementation((text: string) =>
      text === "existing text"
        ? { findings: [], records: existing }
        : { findings: [], records: [] },
    );

    const written = appendRecord(contextOf(), "signers add", "/keys/alice", record());

    expect(written.file).toBe(file);
    expect(written.record).toStrictEqual({ seq: 2, signature: "SIGNATURE" });
    expect(readFileSync(file, "utf8")).toBe(
      `${JSON.stringify(existing[0])}\n${JSON.stringify(existing[1])}\n${JSON.stringify({ seq: 2, signature: "SIGNATURE" })}\n`,
    );
    expect(mocks.nextRegistryPayload).toHaveBeenCalledWith(
      existing[1],
      "genesis-of-0",
      record(),
      "SHA256:signer",
    );
    expect(mocks.signWithSshKeygen).toHaveBeenCalledWith(
      "/keys/alice",
      expect.stringMatching(/^agboss/u),
      "payload-2",
      { SIGNING: "env" },
    );
    expect(mocks.verifyRegistry).toHaveBeenLastCalledWith(
      expect.stringContaining("SIGNATURE"),
      {},
      "ssh-key",
    );
  });

  it("starts the chain where the registry has none: no file, no genesis to continue", () => {
    const file = fileOf();

    const written = appendRecord(
      contextOf(),
      "signers init",
      "/keys/alice",
      record({ op: "genesis" }),
    );

    expect(written.record).toStrictEqual({ seq: 0, signature: "SIGNATURE" });
    expect(readFileSync(file, "utf8")).toBe(
      `${JSON.stringify({ seq: 0, signature: "SIGNATURE" })}\n`,
    );
    expect(mocks.nextRegistryPayload).toHaveBeenCalledWith(
      undefined,
      undefined,
      record({ op: "genesis" }),
      "SHA256:signer",
    );
    expect(mocks.verifyRegistry).toHaveBeenCalledTimes(1);
  });

  it("writes into a folder that is not there yet", () => {
    const file = fileOf();

    appendRecord(contextOf(), "signers init", "/keys/alice", record());

    expect(readFileSync(file, "utf8")).toContain("SIGNATURE");
  });

  it("refuses a signing key that is no Ed25519 or ECDSA key before it signs anything", () => {
    fileOf();
    mocks.publicKeyOfLine.mockReturnValue(undefined);

    expect(() => appendRecord(contextOf(), "signers add", "/keys/rsa", record())).toThrow(
      expect.objectContaining({
        kind: "usage",
        code: "usage.option-value",
        message:
          "the signing key is not an Ed25519 or ECDSA P-256 key — see agboss help signers add",
      }),
    );
    expect(mocks.signWithSshKeygen).not.toHaveBeenCalled();
  });

  it("writes nothing for a record that the chain does not verify with, and names every error but no warning", () => {
    const file = fileOf();
    mocks.verifyRegistry.mockReturnValue({
      findings: [
        { severity: "warning", message: "only a warning" },
        { severity: "error", message: "first error" },
        { severity: "error", message: "second error" },
      ],
      records: [],
    });

    expect(() => appendRecord(contextOf(), "signers add", "/keys/alice", record())).toThrow(
      expect.objectContaining({
        kind: "usage",
        code: "usage.signing-rejected",
        message:
          "agboss signers add: the record does not verify (first error; second error) — nothing was written",
      }),
    );
    expect(() => readFileSync(file, "utf8")).toThrow();
  });

  it("writes a record whose chain has warnings only", () => {
    const file = fileOf();
    mocks.verifyRegistry.mockReturnValue({
      findings: [{ severity: "warning", message: "only a warning" }],
      records: [],
    });

    appendRecord(contextOf(), "signers add", "/keys/alice", record());

    expect(readFileSync(file, "utf8")).toContain("SIGNATURE");
  });

  it("starts a fresh chain with replace: true, ignoring prior records and verifying against signingModeOf", () => {
    const file = fileOf();
    mocks.readTrust.mockReturnValue({ mode: "hardware", registryText: "existing text" });
    mocks.signingModeOf.mockReturnValue("ssh-key");
    mocks.verifyRegistry.mockReturnValue({ findings: [], records: [{ seq: 0 }] });

    const written = appendRecord(
      contextOf(),
      "signers reset",
      "/keys/bob",
      record({ op: "genesis" }),
      { replace: true },
    );

    expect(written.record).toStrictEqual({ seq: 0, signature: "SIGNATURE" });
    expect(readFileSync(file, "utf8")).toBe(
      `${JSON.stringify({ seq: 0, signature: "SIGNATURE" })}\n`,
    );
    expect(mocks.nextRegistryPayload).toHaveBeenCalledWith(
      undefined,
      undefined,
      record({ op: "genesis" }),
      "SHA256:signer",
    );
    expect(mocks.signingModeOf).toHaveBeenCalledWith(dir);
    expect(mocks.readTrust).not.toHaveBeenCalled();
    expect(mocks.verifyRegistry).toHaveBeenCalledExactlyOnceWith(
      `${JSON.stringify({ seq: 0, signature: "SIGNATURE" })}\n`,
      {},
      "ssh-key",
    );
  });
});
