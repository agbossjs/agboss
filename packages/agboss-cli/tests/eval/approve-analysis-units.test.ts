/**
 * #1467: what `eval review | approve | deprecate` share — the analysis of the project (every item's derived state), the refusals
 * where signing cannot go on, and the signing of a batch, verified against the registry before a line is written. The surfaces,
 * the trust files and the signature are given, the ledger's own derivation is the core's.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_NAMESPACE, ChangeKind, ItemState } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { humanTouchError } from "../../src/cli/human-touch.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    collectSurfaces: vi.fn(),
    readTrust: vi.fn(),
    baseRefOf: vi.fn(),
    hasBaselineOf: vi.fn(),
    publicKeyTextOf: vi.fn(),
    signWithSshKeygen: vi.fn(),
    publicKeyOfLine: vi.fn(),
    batchPayloadOf: vi.fn(),
    lineOfBatch: vi.fn(),
    textToSign: vi.fn(),
    verifyLedgerOfSigning: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("../../src/eval/surfaces-cli.js", () => ({ collectSurfaces: lazy("collectSurfaces") }));
vi.mock("../../src/eval/trust-store.js", () => ({ readTrust: lazy("readTrust") }));
vi.mock("../../src/eval/baseline-presence.js", () => ({
  baseRefOf: lazy("baseRefOf"),
  hasBaselineOf: lazy("hasBaselineOf"),
  hasBaselineIn: () => false,
}));
vi.mock("../../src/eval/ssh-sign.js", () => ({
  publicKeyTextOf: lazy("publicKeyTextOf"),
  signWithSshKeygen: lazy("signWithSshKeygen"),
}));
vi.mock("@agboss/core/internal", async (importOriginal) => {
  const real = await importOriginal<typeof import("@agboss/core/internal")>();
  return {
    ...real,
    publicKeyOfLine: lazy("publicKeyOfLine"),
    batchPayloadOf: lazy("batchPayloadOf"),
    lineOfBatch: lazy("lineOfBatch"),
    textToSign: lazy("textToSign"),
    // the first call of the analysis (an empty ledger) is the core's own; the verification of a signed batch is given
    verifyLedger: (
      text: string,
      ...rest: Parameters<typeof real.verifyLedger> extends [string, ...infer R] ? R : never
    ) =>
      text === ""
        ? real.verifyLedger(text, ...rest)
        : (lazy("verifyLedgerOfSigning")(text, ...rest) as ReturnType<typeof real.verifyLedger>),
  };
});

const {
  analyse,
  describeGroup,
  inSuite,
  NEEDS_SIGNING,
  projectHasBaseline,
  requireHuman,
  requireRegistry,
  signAndAppend,
} = await import("../../src/eval/approve-analysis.js");

type Trust = Parameters<typeof requireHuman>[1];
type Registry = ReturnType<typeof requireRegistry>;
const contextOf = (values: OptionValues = {}, io: object = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "eval approve",
    values,
    io: { cwd: "/p", env: { process: "env" }, trustedEnv: { trusted: "env" }, ...io },
  });
const refusal = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    return error as CliError;
  }
  throw new Error("expected a refusal");
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe("an item of a suite's selection", () => {
  it("is the suite's policy and its cases, nothing that only starts like them", () => {
    expect(inSuite("suite-policy:s", "s")).toBe(true);
    expect(inSuite("case:s/a", "s")).toBe(true);
    expect(inSuite("case:s/a/b", "s")).toBe(true);
    expect(inSuite("suite-policy:s2", "s")).toBe(false);
    expect(inSuite("case:s2/a", "s")).toBe(false);
    expect(inSuite("case:s", "s")).toBe(false);
    expect(inSuite("judge:s", "s")).toBe(false);
    expect(inSuite("xsuite-policy:s", "s")).toBe(false);
    expect(inSuite("project-policy", "s")).toBe(false);
  });
});

describe("what a group of changes is called", () => {
  it("is its count, its kind of item and its kind of change", () => {
    expect(
      describeGroup(
        asFixture<Parameters<typeof describeGroup>[0]>({
          count: 3,
          itemKind: "case",
          kind: "semantic",
        }),
      ),
    ).toBe("3 × case: semantic");
  });
});

describe("the registry a signature needs", () => {
  const trustOf = (registry: unknown): Trust => asFixture<Trust>({ registry });

  it("is refused where the project has none, naming how to start", () => {
    const error = refusal(() => requireRegistry(trustOf(undefined), "eval approve"));

    expect([error.kind, error.code]).toEqual(["language", "eval.signing-not-initialized"]);
    expect(error.message).toBe(`agboss eval approve: ${NEEDS_SIGNING}`);
    expect(NEEDS_SIGNING).toBe(
      "signing is not initialized: run `agboss signers init --key <your key>` once, so approvals have a registry to be checked against",
    );
  });

  it("is refused where it does not verify, with the first error it has; warnings do not refuse it", () => {
    const broken = refusal(() =>
      requireRegistry(
        trustOf({
          findings: [
            { severity: "warning", message: "old key" },
            { severity: "error", message: "pin mismatch" },
            { severity: "error", message: "later" },
          ],
        }),
        "eval deprecate",
      ),
    );
    const registry = { findings: [{ severity: "warning", message: "old key" }] };

    expect([broken.kind, broken.code, broken.message]).toEqual([
      "language",
      "eval.registry-invalid",
      "agboss eval deprecate: pin mismatch",
    ]);
    expect(requireRegistry(trustOf(registry), "eval approve")).toBe(registry);
    expect(requireRegistry(trustOf({ findings: [] }), "eval approve")).toEqual({ findings: [] });
  });
});

describe("what an agent in a shell cannot do", () => {
  const trust = (mode: string): Trust => asFixture<Trust>({ mode });

  it("is touch a hardware key: refused at once, with the command to hand to a person", () => {
    const error = refusal(() => {
      requireHuman(
        contextOf({}, { stdinIsTTY: false }),
        trust("hardware"),
        "eval approve",
        "agboss eval approve --key <k>",
      );
    });

    expect(error.code).toBe("usage.human-touch-required");
    expect(error.message).toBe(
      humanTouchError("eval approve", "agboss eval approve --key <k>").message,
    );
    expect(error.advice).toEqual({
      humanActionRequired: true,
      nextCommand: "agboss eval approve --key <k>",
      hint: "hand nextCommand to a person at an interactive terminal; it cannot run in this shell",
    });
    expect(
      refusal(() => {
        requireHuman(contextOf({}, {}), trust("hardware"), "eval approve", "next");
      }).code,
    ).toBe("usage.human-touch-required");
  });

  it("is nothing for a person at a terminal, and nothing where the project signs with a key file or does not sign", () => {
    expect(() => {
      requireHuman(contextOf({}, { stdinIsTTY: true }), trust("hardware"), "c", "n");
    }).not.toThrow();
    for (const mode of ["ssh-key", "none"])
      expect(() => {
        requireHuman(contextOf({}, { stdinIsTTY: false }), trust(mode), "c", "n");
      }).not.toThrow();
  });
});

describe("whether the project has a baseline", () => {
  it("is asked of the base branch --base names, and of the folder, in the command's own name", () => {
    mocks.baseRefOf.mockReturnValue("origin/main");
    mocks.hasBaselineOf.mockReturnValue(true);
    const context = contextOf();

    expect(projectHasBaseline(context, "eval approve")).toBe(true);
    expect(mocks.baseRefOf).toHaveBeenCalledWith(context, "eval approve");
    expect(mocks.hasBaselineOf).toHaveBeenCalledWith(context, "origin/main");

    mocks.hasBaselineOf.mockReturnValue(false);
    expect(projectHasBaseline(context)).toBe(false);
    expect(mocks.baseRefOf).toHaveBeenLastCalledWith(context, "eval review");
  });
});

describe("the analysis of the project", () => {
  const surface = (itemId: string, hash: string, sourceDigest?: string) => ({
    itemId,
    hash,
    ...(sourceDigest === undefined ? {} : { sourceDigest }),
    parts: {},
  });
  const collected = (surfaces: ReturnType<typeof surface>[]) => ({
    surfaces: new Map(surfaces.map((one) => [one.itemId, one])),
    root: "/p",
    suiteFiles: new Map([["s", "/p/s.ts"]]),
    cohorts: new Map([["case:s/a", ["*"]]]),
    intentFiles: { intents: new Map(), problems: [] },
    projectPolicy: "policy-hash",
    applicationDigestOf: () => "app",
    sourceProblems: [{ file: "a.ts", message: "m" }],
  });
  const record = (itemId: string, surfaceHash: string, sourceDigest?: string) => ({
    entry: {
      recordId: `r-${itemId}`,
      itemId,
      surfaceHash,
      previousRecordIds: [],
      changeKind: ChangeKind.Structural,
      ...(sourceDigest === undefined ? {} : { sourceDigest }),
    },
    batch: { batchId: "b" },
    signer: { status: "active" },
  });
  const ledgerOf = (...records: ReturnType<typeof record>[]) => ({
    batches: [],
    findings: [],
    records: new Map(records.map((one) => [one.entry.recordId, one])),
  });
  const trustOf = (ledger: unknown) => ({ mode: "ssh-key", ledger });

  beforeEach(() => {
    mocks.baseRefOf.mockReturnValue(undefined);
    mocks.hasBaselineOf.mockReturnValue(true);
  });

  it("collects the surfaces with the policy and the intent changes, of the suite when one is asked for, and passes on what it found", async () => {
    mocks.collectSurfaces.mockResolvedValue(collected([surface("case:s/a", "h1")]));
    mocks.readTrust.mockReturnValue(trustOf(undefined));
    const context = contextOf();

    const found = await analyse(context);
    await analyse(contextOf({ suite: "s" }), "eval approve");
    await analyse(contextOf(), "eval review", { withSourceProblems: false });
    await analyse(contextOf(), "eval review", { withSourceProblems: true });

    expect(mocks.collectSurfaces.mock.calls.map((call) => call[1] as unknown)).toEqual([
      { withPolicy: true, withIntents: true },
      { withPolicy: true, withIntents: true, suite: "s" },
      { withPolicy: true, withIntents: true, withSourceProblems: false },
      { withPolicy: true, withIntents: true },
    ]);
    expect(mocks.readTrust).toHaveBeenCalledWith(context, "/p");
    expect(found).toMatchObject({
      root: "/p",
      projectPolicy: "policy-hash",
      cohorts: new Map([["case:s/a", ["*"]]]),
      suiteFiles: new Map([["s", "/p/s.ts"]]),
      sourceProblems: [{ file: "a.ts", message: "m" }],
      trust: { mode: "ssh-key" },
    });
    expect(found.applicationDigestOf()).toBe("app");
    expect([...found.surfaces.keys()]).toEqual(["case:s/a"]);
    expect(mocks.baseRefOf).toHaveBeenNthCalledWith(1, context, "eval review");
    expect(mocks.baseRefOf).toHaveBeenNthCalledWith(2, expect.anything(), "eval approve");
  });

  it("has every item a draft where the project has no ledger, and says so: an error once there is a baseline, a notice before", async () => {
    mocks.collectSurfaces.mockResolvedValue(
      collected([surface("case:s/a", "h1"), surface("judge:j", "h2")]),
    );
    mocks.readTrust.mockReturnValue(trustOf(undefined));

    const withBaseline = await analyse(contextOf());
    mocks.hasBaselineOf.mockReturnValue(false);
    const without = await analyse(contextOf());

    expect(withBaseline.statuses.map((one) => [one.itemId, one.state])).toEqual([
      ["case:s/a", ItemState.Draft],
      ["judge:j", ItemState.Draft],
    ]);
    expect(withBaseline.findings.map((one) => one.severity)).toEqual(["error", "error"]);
    expect(without.findings.map((one) => one.severity)).toEqual(["warning", "warning"]);
  });

  it("holds each item to the ledger by its surface hash and its source digest", async () => {
    mocks.collectSurfaces.mockResolvedValue(
      collected([
        surface("case:s/a", "h1", "d1"),
        surface("case:s/b", "h2", "d2"),
        surface("case:s/c", "h3"),
        surface("case:s/d", "h4", "d4"),
      ]),
    );
    mocks.readTrust.mockReturnValue(
      trustOf(
        ledgerOf(
          record("case:s/a", "h1", "d1"),
          record("case:s/b", "h2", "other"),
          record("case:s/c", "h3"),
          record("case:s/d", "stale", "d4"),
        ),
      ),
    );

    const found = await analyse(contextOf());

    expect(found.statuses.map((one) => [one.itemId, one.state])).toEqual([
      ["case:s/a", ItemState.Approved],
      ["case:s/b", ItemState.Stale],
      ["case:s/c", ItemState.Approved],
      ["case:s/d", ItemState.Stale],
    ]);
  });

  it("names what the ledger holds that the project no longer has, unless a suite is asked for and the item is none of its own", async () => {
    mocks.collectSurfaces.mockResolvedValue(collected([surface("case:s/a", "h1")]));
    mocks.readTrust.mockReturnValue(
      trustOf(
        ledgerOf(
          record("case:s/a", "h1"),
          record("case:s/gone", "h9"),
          record("case:t/other", "h8"),
          record("suite-policy:s", "h7"),
        ),
      ),
    );

    const whole = await analyse(contextOf());
    const suite = await analyse(contextOf({ suite: "s" }));

    expect(whole.statuses.map((one) => one.itemId)).toEqual([
      "case:s/a",
      "case:s/gone",
      "case:t/other",
      "suite-policy:s",
    ]);
    expect(suite.statuses.map((one) => one.itemId)).toEqual([
      "case:s/a",
      "case:s/gone",
      "suite-policy:s",
    ]);
  });
});

describe("the signing of a batch", () => {
  const registry = asFixture<Registry>({ genesisHash: "genesis" });
  const itemsToSign = [
    asFixture<Parameters<typeof signAndAppend>[3][number]>({ itemId: "case:s/a" }),
  ];
  const payload = (recordIds: string[]) => ({
    batchId: "batch-7",
    entries: recordIds.map((recordId) => ({ recordId })),
  });
  const ledgerIn = () =>
    join(mkdtempSync(join(tmpdir(), "agboss-sign-")), "eval", "approvals.jsonl");
  const foundOf = (ledgerText: string, path = ledgerIn()) =>
    asFixture<Parameters<typeof signAndAppend>[1]>({
      trust: { ledgerText, mode: "ssh-key", paths: { ledger: path } },
    });
  const run = (found: ReturnType<typeof foundOf>, values: OptionValues = { key: "/keys/alice" }) =>
    signAndAppend(contextOf(values), found, registry, itemsToSign, "eval approve");

  beforeEach(() => {
    mocks.publicKeyTextOf.mockReturnValue("ssh-ed25519 KEY");
    mocks.publicKeyOfLine.mockReturnValue({ fingerprint: "SHA256:alice" });
    mocks.batchPayloadOf.mockReturnValue(payload(["r1", "r2"]));
    mocks.textToSign.mockReturnValue("text to sign");
    mocks.signWithSshKeygen.mockReturnValue("signature");
    mocks.lineOfBatch.mockReturnValue('{"line":1}');
    mocks.verifyLedgerOfSigning.mockReturnValue({
      records: new Map([
        ["r1", {}],
        ["r2", {}],
      ]),
      findings: [],
    });
  });

  it("names the key it needs where none is given, or the file is no key of a kind it signs with", () => {
    for (const values of [{}, { key: "" }, { key: true }]) {
      const error = refusal(() => run(foundOf(""), values));

      expect([error.kind, error.code]).toEqual(["usage", "usage.missing-argument"]);
      expect(error.message).toBe(
        "--key <path> names the signing key: an Ed25519 or ECDSA P-256 key, a FIDO2 sk- key included — see agboss help eval approve",
      );
    }
    mocks.publicKeyOfLine.mockReturnValue(undefined);
    expect(refusal(() => run(foundOf(""))).code).toBe("usage.missing-argument");
    expect(mocks.signWithSshKeygen).not.toHaveBeenCalled();
  });

  it("signs the payload of the items, with the registry's genesis and the key's fingerprint, in the approval namespace, with the trusted environment", () => {
    const before = Date.now();

    run(foundOf(""));

    expect(mocks.publicKeyTextOf).toHaveBeenCalledWith("/keys/alice");
    expect(mocks.publicKeyOfLine).toHaveBeenCalledWith("ssh-ed25519 KEY");
    const [genesis, fingerprint, at, items] = mocks.batchPayloadOf.mock.calls[0] as [
      string,
      string,
      string,
      unknown,
    ];
    expect([genesis, fingerprint, items]).toEqual(["genesis", "SHA256:alice", itemsToSign]);
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before);
    expect(mocks.textToSign).toHaveBeenCalledWith(payload(["r1", "r2"]));
    expect(mocks.signWithSshKeygen).toHaveBeenCalledWith(
      "/keys/alice",
      APPROVAL_NAMESPACE,
      "text to sign",
      {
        trusted: "env",
      },
    );
  });

  it("asks no genesis of a registry that has none yet: it is the empty text", () => {
    signAndAppend(
      contextOf({ key: "/k" }),
      foundOf(""),
      asFixture<Registry>({}),
      itemsToSign,
      "eval approve",
    );

    expect(mocks.batchPayloadOf.mock.calls[0]?.[0]).toBe("");
  });

  it("appends the batch as a line to the ledger, after a line end where the file has none, and returns its id", () => {
    const path = ledgerIn();

    expect(run(foundOf("", path))).toBe("batch-7");
    expect(readFileSync(path, "utf8")).toBe('{"line":1}\n');

    mocks.lineOfBatch.mockReturnValue('{"line":2}');
    run(foundOf('{"line":1}\n', path));
    expect(readFileSync(path, "utf8")).toBe('{"line":1}\n{"line":2}\n');

    run(foundOf('{"line":2}', path));
    expect(readFileSync(path, "utf8")).toBe('{"line":1}\n{"line":2}\n\n{"line":2}\n');
  });

  it("verifies the ledger as it would be, against the registry and at the level in force, before it writes a line", () => {
    const path = ledgerIn();

    run(foundOf('{"line":0}\n', path));

    expect(mocks.verifyLedgerOfSigning).toHaveBeenCalledWith(
      '{"line":0}\n{"line":1}\n',
      registry,
      "ssh-key",
    );
  });

  it("creates the ledger's folder where there is none, and the ledger", () => {
    const path = ledgerIn();
    expect(existsSync(join(path, ".."))).toBe(false);

    run(foundOf("", path));

    expect(existsSync(path)).toBe(true);
  });

  it("writes nothing where the signature does not verify: not one entry, or only some of them, are in the ledger", () => {
    for (const records of [[], ["r1"]]) {
      const path = ledgerIn();
      mocks.verifyLedgerOfSigning.mockReturnValue({
        records: new Map(records.map((id) => [id, {}])),
        findings: [{ message: "unknown signer" }, { message: "bad signature" }],
      });

      const error = refusal(() => run(foundOf("", path)));

      expect([error.kind, error.code]).toEqual(["usage", "usage.signing-rejected"]);
      expect(error.message).toBe(
        "agboss eval approve: the signature does not verify against the registry (unknown signer; bad signature) — nothing was written",
      );
      expect(existsSync(path)).toBe(false);
    }
  });

  it("says no registered approver holds the key where the verification has nothing more to say", () => {
    mocks.verifyLedgerOfSigning.mockReturnValue({ records: new Map(), findings: [] });

    expect(refusal(() => run(foundOf(""))).message).toBe(
      "agboss eval approve: the signature does not verify against the registry (no registered approver holds this key) — nothing was written",
    );
  });

  it("is signed by the files it is given: the ledger already there is kept", () => {
    const path = ledgerIn();
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, '{"old":true}\n');

    run(foundOf('{"old":true}\n', path));

    expect(readFileSync(path, "utf8")).toBe('{"old":true}\n{"line":1}\n');
  });
});
