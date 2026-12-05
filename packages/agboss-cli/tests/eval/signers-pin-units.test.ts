/**
 * `agboss signers pin [--save-local]`: the root of the registry and its checkpoint to pin outside the repository — what it
 * refuses (no registry; a registry that does not verify, when it is to be saved), what it prints, and what it saves.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = { readTrust: vi.fn(), saveLocalPin: vi.fn(), registryRecordHash: vi.fn() };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("../../src/eval/trust-store.js", () => ({
  readTrust: lazy("readTrust"),
  saveLocalPin: lazy("saveLocalPin"),
}));
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  registryRecordHash: lazy("registryRecordHash"),
}));

const { signersPinCommand } = await import("../../src/eval/signers-pin.js");

const said: string[] = [];
const contextOf = (values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "signers pin",
    values,
    positionals: [],
    io: { cwd: "/project", env: { process: "env" }, trustedEnv: { trusted: "env" } },
    say: (line: string) => said.push(line),
  });
const registryOf = (parts: object = {}) => ({
  genesisHash: "genesis",
  findings: [],
  records: [{ seq: 0 }, { seq: 3 }, { seq: 7 }],
  ...parts,
});
const refusal = async (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (caught: unknown) => caught as CliError,
  );

beforeEach(() => {
  said.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.readTrust.mockReturnValue({ registry: registryOf() });
  mocks.registryRecordHash.mockImplementation(
    (record: { seq: number }) => `hash-${String(record.seq)}`,
  );
  mocks.saveLocalPin.mockReturnValue("/home/pins/p.json");
});

describe("agboss signers pin", () => {
  it("is refused where there is no registry, or one with no first record, naming how to start", async () => {
    for (const registry of [undefined, registryOf({ genesisHash: undefined })]) {
      mocks.readTrust.mockReturnValue({ registry });

      const error = await refusal(signersPinCommand(contextOf()));

      expect([error?.kind, error?.code]).toEqual(["language", "eval.signing-not-initialized"]);
      expect(error?.message).toBe(
        "agboss signers pin: no registry to pin — agboss signers init --key <path>",
      );
    }
  });

  it("reads the registry of the working directory", async () => {
    const context = contextOf();

    await signersPinCommand(context);

    expect(mocks.readTrust).toHaveBeenCalledWith(context, "/project");
  });

  it("prints the root and the checkpoint: the sequence and the hash of the last record", async () => {
    const outcome = await signersPinCommand(contextOf());

    expect(said).toEqual(["AGBOSS_SIGNERS_ROOT=genesis", "AGBOSS_SIGNERS_CHECKPOINT=7:hash-7"]);
    expect(outcome).toEqual({
      result: { registryGenesisHash: "genesis", minimumSequence: 7, minimumHead: "hash-7" },
    });
    expect(mocks.saveLocalPin).not.toHaveBeenCalled();
  });

  it("checkpoints sequence 0 with no head for a registry that holds no record yet", async () => {
    mocks.readTrust.mockReturnValue({ registry: registryOf({ records: [] }) });

    const outcome = await signersPinCommand(contextOf());

    expect(said).toEqual(["AGBOSS_SIGNERS_ROOT=genesis", "AGBOSS_SIGNERS_CHECKPOINT=0:"]);
    expect(outcome.result).toEqual({
      registryGenesisHash: "genesis",
      minimumSequence: 0,
      minimumHead: "",
    });
    expect(mocks.registryRecordHash).not.toHaveBeenCalled();
  });

  it("pins what it printed outside the repository with --save-local, with the trusted environment, and says where", async () => {
    await signersPinCommand(contextOf({ "save-local": true }));

    expect(mocks.saveLocalPin).toHaveBeenCalledWith(
      "/project",
      { trusted: "env" },
      "genesis",
      7,
      "hash-7",
    );
    expect(said).toEqual([
      "AGBOSS_SIGNERS_ROOT=genesis",
      "AGBOSS_SIGNERS_CHECKPOINT=7:hash-7",
      "pinned locally → /home/pins/p.json",
    ]);
  });

  it("saves nothing for a --save-local that is not the flag", async () => {
    for (const value of ["true", false, undefined])
      await signersPinCommand(contextOf({ "save-local": value }));

    expect(mocks.saveLocalPin).not.toHaveBeenCalled();
  });

  it("prints the pin of a registry that does not verify, so a person can see it, but saves none: nothing is pinned to a broken registry", async () => {
    mocks.readTrust.mockReturnValue({
      registry: registryOf({
        findings: [
          { severity: "warning", message: "old key" },
          { severity: "error", message: "pin mismatch" },
        ],
      }),
    });

    const shown = await signersPinCommand(contextOf());
    const error = await refusal(signersPinCommand(contextOf({ "save-local": true })));

    expect(said.slice(0, 2)).toEqual([
      "AGBOSS_SIGNERS_ROOT=genesis",
      "AGBOSS_SIGNERS_CHECKPOINT=7:hash-7",
    ]);
    expect(shown.result).toMatchObject({ minimumSequence: 7 });
    expect([error?.kind, error?.code]).toEqual(["language", "eval.registry-invalid"]);
    expect(error?.message).toBe(
      "agboss signers pin: the registry does not verify, so it is not pinned: pin mismatch",
    );
    expect(mocks.saveLocalPin).not.toHaveBeenCalled();
  });

  it("saves the pin of a registry with warnings only", async () => {
    mocks.readTrust.mockReturnValue({
      registry: registryOf({ findings: [{ severity: "warning", message: "old key" }] }),
    });

    await signersPinCommand(contextOf({ "save-local": true }));

    expect(mocks.saveLocalPin).toHaveBeenCalledTimes(1);
  });
});
