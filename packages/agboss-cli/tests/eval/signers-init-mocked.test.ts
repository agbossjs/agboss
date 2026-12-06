/**
 * #1467 (ADR-0038): `agboss signers init` against a trust store and a signer of the test's own — what it refuses, what it says and
 * pins, and the signature over an existing gates.yaml that is written into the ledger (with the folder it needs) or left out where
 * the project has none. The files it writes are real.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";

const mocks = vi.hoisted(() => ({
  appendRecord: vi.fn(),
  requireHuman: vi.fn(),
  signerOf: vi.fn(),
  publicKeyTextOf: vi.fn(),
  signWithSshKeygen: vi.fn(),
  saveLocalPin: vi.fn(),
  trustPathsOf: vi.fn(),
  policySurfaceOf: vi.fn(),
  publicKeyOfLine: vi.fn(),
  batchPayloadOf: vi.fn(),
  lineOfBatch: vi.fn(),
}));
vi.mock("../../src/eval/signers-registry.js", () => ({
  appendRecord: mocks.appendRecord,
  requireHuman: mocks.requireHuman,
  signerOf: mocks.signerOf,
}));
vi.mock("../../src/eval/ssh-sign.js", () => ({
  publicKeyTextOf: mocks.publicKeyTextOf,
  signWithSshKeygen: mocks.signWithSshKeygen,
}));
vi.mock("../../src/eval/trust-store.js", () => ({
  saveLocalPin: mocks.saveLocalPin,
  trustPathsOf: mocks.trustPathsOf,
}));
vi.mock("../../src/eval/project-policy.js", () => ({ policySurfaceOf: mocks.policySurfaceOf }));
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  publicKeyOfLine: mocks.publicKeyOfLine,
  batchPayloadOf: mocks.batchPayloadOf,
  lineOfBatch: mocks.lineOfBatch,
  genesisHashOf: () => "GENESIS",
  registryRecordHash: () => "RECORDHASH",
  textToSign: (payload: unknown) => `text(${JSON.stringify(payload)})`,
}));

const { signersInitCommand, signersResetCommand } = await import("../../src/eval/signers-init.js");

const base = mkdtempSync(join(tmpdir(), "agboss-signers-init-"));
let seq = 0;
const projectDir = (gates?: string): string => {
  const root = join(base, `p${String(seq++)}`);
  mkdirSync(root, { recursive: true });
  if (gates !== undefined) writeFileSync(join(root, gates), "signing: { mode: ssh-key }\n");
  return root;
};

const said: string[] = [];
const warned: string[] = [];
const contextOf = (root: string, values: Record<string, string | boolean>): CommandContext =>
  asFixture<CommandContext>({
    values,
    positionals: [],
    io: { cwd: root, env: { TRUSTED: "1" } },
    say: (text: string) => said.push(text),
    warn: (text: string) => warned.push(text),
  });

beforeEach(() => {
  said.length = 0;
  warned.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.publicKeyTextOf.mockReturnValue("ssh-ed25519 KEY");
  mocks.signerOf.mockReturnValue({
    id: "who",
    publicKey: "ssh-ed25519 KEY",
    role: "approver",
    kind: "ssh-key",
  });
  mocks.appendRecord.mockImplementation((context: CommandContext) => ({
    record: { seq: 0 },
    file: join(context.io.cwd, "signers.jsonl"),
  }));
  mocks.saveLocalPin.mockReturnValue("/config/pin.json");
  mocks.policySurfaceOf.mockReturnValue({
    itemId: "project-policy",
    kind: "project-policy",
    hash: "H",
    parts: { a: "1" },
  });
  mocks.publicKeyOfLine.mockReturnValue({ fingerprint: "SHA256:signer" });
  mocks.batchPayloadOf.mockImplementation((...args: unknown[]) => ({ batch: args }));
  mocks.lineOfBatch.mockImplementation(
    (_payload: unknown, signature: string) => `LINE(${signature})`,
  );
  mocks.signWithSshKeygen.mockReturnValue("SIG");
  mocks.trustPathsOf.mockImplementation((_context: unknown, root: string) => ({
    signers: join(root, "signers.jsonl"),
    ledger: join(root, "eval", "approvals.jsonl"),
  }));
});

describe("signers init", () => {
  it("names the first approver `approver` unless --id says otherwise, signs as a human, and makes a registry of one genesis record", async () => {
    const root = projectDir();

    const outcome = await signersInitCommand(contextOf(root, { key: "/keys/me" }));

    expect(mocks.requireHuman).toHaveBeenCalledWith(
      expect.anything(),
      "signers init",
      "agboss signers init --key /keys/me",
    );
    expect(mocks.signerOf).toHaveBeenCalledWith("approver", "ssh-ed25519 KEY", "approver");
    expect(mocks.appendRecord).toHaveBeenCalledWith(expect.anything(), "signers init", "/keys/me", {
      op: "genesis",
      signer: expect.objectContaining({ id: "who" }),
      timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
    });
    expect(outcome.result).toStrictEqual({ registryGenesisHash: "GENESIS", signer: "approver" });
    await signersInitCommand(contextOf(projectDir(), { key: "/keys/me", id: "alice" })).then(
      (again) => {
        expect(again.result).toStrictEqual({ registryGenesisHash: "GENESIS", signer: "alice" });
      },
    );
  });

  it("pins the root and the first record where the machine keeps its pins, and tells how to pin them in CI", async () => {
    const root = projectDir();

    await signersInitCommand(contextOf(root, { key: "/keys/me" }));

    expect(mocks.saveLocalPin).toHaveBeenCalledWith(
      root,
      { TRUSTED: "1" },
      "GENESIS",
      0,
      "RECORDHASH",
    );
    expect(said.slice(0, 2)).toEqual([
      `registry → ${join(root, "signers.jsonl")}`,
      "pinned locally (/config/pin.json); pin it in CI too: AGBOSS_SIGNERS_ROOT=GENESIS AGBOSS_SIGNERS_CHECKPOINT=0:RECORDHASH",
    ]);
    expect(warned).toEqual([
      "with one approver nobody could sign the recovery of a lost key: add a second with `agboss signers add`",
    ]);
  });

  it.each(["gates.yaml", "gates.yml"])(
    "signs an existing %s at once, into the ledger, in a folder it makes, and names the file",
    async (name) => {
      const root = projectDir(name);
      const ledger = join(root, "deep", "er", "approvals.jsonl");
      mocks.trustPathsOf.mockReturnValue({ signers: join(root, "signers.jsonl"), ledger });

      const outcome = await signersInitCommand(contextOf(root, { key: "/keys/me" }));

      expect(readFileSync(ledger, "utf8")).toBe("LINE(SIG)\n");
      expect(said.at(-1)).toBe(`the project policy signed → ${ledger}`);
      expect(outcome.created).toStrictEqual([join(root, "signers.jsonl"), ledger]);
      expect(mocks.batchPayloadOf).toHaveBeenCalledWith(
        "GENESIS",
        "SHA256:signer",
        expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
        [
          {
            itemId: "project-policy",
            itemKind: "project-policy",
            surfaceHash: "H",
            parts: { a: "1" },
            previous: [],
            changeKind: "structural",
            reason: "signers init: the initial project policy",
          },
        ],
      );
      expect(mocks.signWithSshKeygen).toHaveBeenCalledWith(
        "/keys/me",
        expect.stringMatching(/^agboss/u),
        expect.stringContaining("project-policy"),
        { TRUSTED: "1" },
      );
      expect(mocks.policySurfaceOf).toHaveBeenCalledWith(root, {});
    },
  );

  it("appends to a ledger that is already there", async () => {
    const root = projectDir("gates.yaml");
    const ledger = join(root, "eval", "approvals.jsonl");
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, "OLD\n");
    mocks.trustPathsOf.mockReturnValue({ signers: join(root, "signers.jsonl"), ledger });

    await signersInitCommand(contextOf(root, { key: "/keys/me" }));

    expect(readFileSync(ledger, "utf8")).toBe("OLD\nLINE(SIG)\n");
  });

  it("signs nothing for a project that has no gates.yaml, and names only the registry", async () => {
    const root = projectDir();

    const outcome = await signersInitCommand(contextOf(root, { key: "/keys/me" }));

    expect(mocks.signWithSshKeygen).not.toHaveBeenCalled();
    expect(existsSync(join(root, "eval"))).toBe(false);
    expect(said.some((line) => line.startsWith("the project policy signed"))).toBe(false);
    expect(outcome.created).toStrictEqual([join(root, "signers.jsonl")]);
  });

  it("signs nothing for a key the analyzer cannot read, though there is a gates.yaml", async () => {
    const root = projectDir("gates.yaml");
    mocks.publicKeyOfLine.mockReturnValue(undefined);

    const outcome = await signersInitCommand(contextOf(root, { key: "/keys/me" }));

    expect(mocks.signWithSshKeygen).not.toHaveBeenCalled();
    expect(outcome.created).toStrictEqual([join(root, "signers.jsonl")]);
  });

  it("refuses without a key, saying how to name one, and where a registry is already: it is appended to, never replaced", async () => {
    const root = projectDir();

    await expect(signersInitCommand(contextOf(root, { key: "" }))).rejects.toMatchObject({
      kind: "usage",
      code: "usage.missing-argument",
      message:
        "--key <path> names the approver's key (its .pub beside it) — see agboss help signers init",
    });
    writeFileSync(join(root, "signers.jsonl"), "x");
    await expect(signersInitCommand(contextOf(root, { key: "/keys/me" }))).rejects.toMatchObject({
      kind: "conflict",
      code: "signers.already-initialized",
      message: `${join(root, "signers.jsonl")} exists: a registry is appended to (signers add), never replaced — to start over, a person runs agboss signers reset`,
    });
    expect(mocks.appendRecord).not.toHaveBeenCalled();
    expect(mocks.requireHuman).not.toHaveBeenCalled();
  });
});

describe("signers reset", () => {
  it("refuses without a key before checking human touch or confirmation", async () => {
    const root = projectDir();

    await expect(signersResetCommand(contextOf(root, { key: "" }))).rejects.toMatchObject({
      kind: "usage",
      code: "usage.missing-argument",
      message:
        "--key <path> names the approver's key (its .pub beside it) — see agboss help signers reset",
    });
    expect(mocks.requireHuman).not.toHaveBeenCalled();
    expect(mocks.appendRecord).not.toHaveBeenCalled();
  });

  it("requires --yes when signers.jsonl or eval/approvals.jsonl exists, without writing or deleting anything", async () => {
    const withSigners = projectDir();
    writeFileSync(join(withSigners, "signers.jsonl"), "OLD\n");

    await expect(
      signersResetCommand(contextOf(withSigners, { key: "/keys/me" })),
    ).rejects.toMatchObject({
      kind: "usage",
      code: "usage.confirmation-required",
      message:
        "agboss signers reset replaces the signers registry and clears the approval ledger: pass --yes to confirm — see agboss help signers reset",
      advice: {
        hint: "pass --yes to replace signers.jsonl and clear eval/approvals.jsonl",
        nextCommand: "agboss signers reset --key /keys/me --yes",
        humanActionRequired: true,
      },
    });
    expect(mocks.requireHuman).toHaveBeenCalledWith(
      expect.anything(),
      "signers reset",
      "agboss signers reset --key /keys/me --yes",
    );
    expect(mocks.appendRecord).not.toHaveBeenCalled();

    const withLedger = projectDir();
    const ledger = join(withLedger, "eval", "approvals.jsonl");
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, "OLD-BATCH\n");

    await expect(
      signersResetCommand(contextOf(withLedger, { key: "/keys/me" })),
    ).rejects.toMatchObject({
      kind: "usage",
      code: "usage.confirmation-required",
    });
    expect(readFileSync(ledger, "utf8")).toBe("OLD-BATCH\n");
    expect(mocks.appendRecord).not.toHaveBeenCalled();
  });

  it("needs no --yes when neither signers.jsonl nor eval/approvals.jsonl exists", async () => {
    const root = projectDir();

    const outcome = await signersResetCommand(contextOf(root, { key: "/keys/me" }));

    expect(mocks.appendRecord).toHaveBeenCalledWith(
      expect.anything(),
      "signers reset",
      "/keys/me",
      {
        op: "genesis",
        signer: expect.objectContaining({ id: "who" }),
        timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
      },
      { replace: true },
    );
    expect(mocks.signerOf).toHaveBeenCalledWith("approver", "ssh-ed25519 KEY", "approver");
    expect(mocks.saveLocalPin).toHaveBeenCalledWith(
      root,
      { TRUSTED: "1" },
      "GENESIS",
      0,
      "RECORDHASH",
      { force: true },
    );
    expect(said).toEqual([
      `registry reset → ${join(root, "signers.jsonl")}`,
      "pinned locally (/config/pin.json); update the pin in CI too: AGBOSS_SIGNERS_ROOT=GENESIS AGBOSS_SIGNERS_CHECKPOINT=0:RECORDHASH",
    ]);
    expect(warned).toEqual([
      "with one approver nobody could sign the recovery of a lost key: add a second with `agboss signers add`",
      "previous approvals were cleared: re-approve your eval suites with `agboss eval approve`",
    ]);
    expect(outcome).toStrictEqual({
      result: {
        registryGenesisHash: "GENESIS",
        minimumSequence: 0,
        minimumHead: "RECORDHASH",
        signer: "approver",
        clearedLedger: false,
      },
      modified: [join(root, "signers.jsonl")],
    });
  });

  it.each(["gates.yaml", "gates.yml"])(
    "clears the old ledger, replaces signers, forces the local pin and re-signs %s with --yes",
    async (name) => {
      const root = projectDir(name);
      const signers = join(root, "signers.jsonl");
      const ledger = join(root, "eval", "approvals.jsonl");
      writeFileSync(signers, "OLD-SIGNERS\n");
      mkdirSync(dirname(ledger), { recursive: true });
      writeFileSync(ledger, "OLD-APPROVAL\n");

      const outcome = await signersResetCommand(
        contextOf(root, { key: "/keys/me", id: "alice", yes: true }),
      );

      expect(mocks.signerOf).toHaveBeenCalledWith("alice", "ssh-ed25519 KEY", "approver");
      expect(readFileSync(ledger, "utf8")).toBe("LINE(SIG)\n");
      expect(mocks.batchPayloadOf).toHaveBeenCalledWith(
        "GENESIS",
        "SHA256:signer",
        expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
        [
          expect.objectContaining({
            itemId: "project-policy",
            reason: "signers reset: the initial project policy",
          }),
        ],
      );
      expect(said).toEqual([
        `registry reset → ${signers}`,
        `approval ledger cleared → ${ledger}`,
        "pinned locally (/config/pin.json); update the pin in CI too: AGBOSS_SIGNERS_ROOT=GENESIS AGBOSS_SIGNERS_CHECKPOINT=0:RECORDHASH",
        `the project policy signed → ${ledger}`,
      ]);
      expect(outcome).toStrictEqual({
        result: {
          registryGenesisHash: "GENESIS",
          minimumSequence: 0,
          minimumHead: "RECORDHASH",
          signer: "alice",
          clearedLedger: true,
        },
        modified: [signers, ledger],
      });
    },
  );

  it("leaves the cleared ledger removed when there is no gates.yaml", async () => {
    const root = projectDir();
    const ledger = join(root, "eval", "approvals.jsonl");
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, "OLD-APPROVAL\n");

    const outcome = await signersResetCommand(contextOf(root, { key: "/keys/me", yes: true }));

    expect(existsSync(ledger)).toBe(false);
    expect(mocks.signWithSshKeygen).not.toHaveBeenCalled();
    expect(outcome).toStrictEqual({
      result: {
        registryGenesisHash: "GENESIS",
        minimumSequence: 0,
        minimumHead: "RECORDHASH",
        signer: "approver",
        clearedLedger: true,
      },
      modified: [join(root, "signers.jsonl")],
    });
  });

  it("leaves the existing ledger intact if appendRecord fails", async () => {
    const root = projectDir();
    const ledger = join(root, "eval", "approvals.jsonl");
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, "KEEP-ME\n");
    mocks.appendRecord.mockImplementation(() => {
      throw new Error("signing failed");
    });

    await expect(
      signersResetCommand(contextOf(root, { key: "/keys/me", yes: true })),
    ).rejects.toThrow("signing failed");
    expect(readFileSync(ledger, "utf8")).toBe("KEEP-ME\n");
    expect(mocks.saveLocalPin).not.toHaveBeenCalled();
  });
});
