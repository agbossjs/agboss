/**
 * #1031 AC2, decisions 134 and 147, composed with #1468: unit tests for `src/eval/migrate-cases-holdout.ts`
 * and `src/eval/migrate-cases-holdout-files.ts` (`agboss eval migrate-cases --holdout-only`).
 */
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendHoldoutRecord,
  bundleOfRecords,
  canarySweep,
  canonicalJson,
  caseIdOf,
  createFilesystemHoldoutStore,
  custodianPayloadOf,
  genesisHashOf,
  HOLDOUT_NAMESPACE,
  holdoutReferenceOf,
  ItemState,
  nextRegistryPayload,
  parseDatasetRecords,
  publicKeyOfLine,
  registryPayloadOf,
  sha256Hex,
  SIGNERS_NAMESPACE,
  SignerRole,
  signSshsig,
  verifyRegistry,
  type ChainAccess,
  type FoundEvalSuite,
  type HoldoutBundle,
  type HoldoutStore,
} from "@agboss/core/internal";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CliApplication } from "../../src/cli/cli-application.js";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import type { CaseTransform, RecordSite } from "../../src/eval/migrate-cases-transform.js";
import type { MigrateCasesResult } from "../../src/eval/migrate-cases-types.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    loadCliApplication: vi.fn(),
    loadEvalSuites: vi.fn(),
    checkEvalSuite: vi.fn(),
    graphOf: vi.fn(),
    storeOf: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});

vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: lazy("loadCliApplication"),
}));
vi.mock("../../src/eval/node-coverage/input.js", () => ({
  graphOf: lazy("graphOf"),
}));
vi.mock("../../src/eval/holdout-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/eval/holdout-access.js")>();
  return {
    ...actual,
    storeOf: (...args: Parameters<typeof actual.storeOf>) =>
      (mocks.storeOf(...args) as HoldoutStore | undefined) ?? actual.storeOf(...args),
  };
});
vi.mock("@agboss/core/internal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agboss/core/internal")>();
  return {
    ...actual,
    loadEvalSuites: lazy("loadEvalSuites"),
    checkEvalSuite: lazy("checkEvalSuite"),
  };
});

const { evalMigrateCasesCommand } = await import("../../src/eval/migrate-cases-cli.js");
const { migrateHoldoutCases } = await import("../../src/eval/migrate-cases-holdout.js");

const CANARY = "CANARY-holdout-secret-91af";
const SUITE_A = "desk-eval-suite";
const SUITE_B = "billing-eval-suite";
const temps: string[] = [];

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function uint32(n: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n, 0);
  return out;
}

function makeEd25519(comment: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const raw = der.subarray(der.length - 32);
  const wire = Buffer.concat([uint32(11), Buffer.from("ssh-ed25519"), uint32(32), raw]);
  const line = `ssh-ed25519 ${wire.toString("base64")} ${comment}`;
  const parsed = publicKeyOfLine(line);
  if (parsed === undefined) throw new Error("expected valid ed25519 key line");
  return { line, parsed, privateKey };
}

function writeVerifiedSigners(root: string) {
  const alice = makeEd25519("alice");
  const bob = makeEd25519("bob");
  const t0 = "2026-12-01T00:00:00.000Z";
  const genesisPayload = {
    seq: 0,
    previous: null,
    registryGenesisHash: null,
    op: "genesis" as const,
    signer: {
      id: "alice",
      publicKey: alice.line,
      role: SignerRole.Approver,
      kind: "ssh-key" as const,
    },
    signedBy: alice.parsed.fingerprint,
    timestamp: t0,
  };
  const genesis = {
    ...genesisPayload,
    signature: signSshsig(
      alice.privateKey,
      alice.parsed,
      registryPayloadOf(genesisPayload),
      SIGNERS_NAMESPACE,
    ),
  };
  const genesisHash = genesisHashOf(genesis);
  const addPayload = nextRegistryPayload(
    genesis,
    genesisHash,
    {
      op: "add",
      signer: {
        id: "bob",
        publicKey: bob.line,
        role: SignerRole.Custodian,
        kind: "ssh-key",
      },
      timestamp: t0,
    },
    alice.parsed.fingerprint,
  );
  const add = {
    ...addPayload,
    signature: signSshsig(
      alice.privateKey,
      alice.parsed,
      registryPayloadOf(addPayload),
      SIGNERS_NAMESPACE,
    ),
  };
  const text = `${JSON.stringify(genesis)}\n${JSON.stringify(add)}\n`;
  writeFileSync(join(root, "signers.jsonl"), text);
  writeFileSync(join(root, "gates.yaml"), "signing:\n  mode: ssh-key\n");
  const registry = verifyRegistry(text, undefined, "ssh-key");
  return {
    registry,
    genesisHash,
    custodian: {
      fingerprint: bob.parsed.fingerprint,
      sign: (msg: string) => signSshsig(bob.privateKey, bob.parsed, msg, HOLDOUT_NAMESPACE),
    },
  };
}

async function publishHoldoutSet(
  storeDir: string,
  trust: ReturnType<typeof writeVerifiedSigners>,
  suite: string,
  records: readonly Record<string, unknown>[],
  retires: readonly string[] = [],
  kind: "publish" | "rotate" = "publish",
): Promise<{ reference: string; bundle: HoldoutBundle }> {
  const store = createFilesystemHoldoutStore(storeDir);
  const made = bundleOfRecords(records);
  if (!("bundle" in made)) throw new Error(`unexpected bundle problem: ${made.problem}`);
  const reference = holdoutReferenceOf(made.bundle.digest);
  await store.writeBundle(made.bundle.digest, made.bundle.text);
  const access: ChainAccess = {
    store,
    registry: trust.registry,
    mode: "ssh-key",
    now: () => new Date("2026-12-02T00:00:00.000Z"),
  };
  await appendHoldoutRecord(access, trust.custodian, (state, place) =>
    custodianPayloadOf(state, { kind, suite, reference, bundle: made.bundle, retires }, place),
  );
  return { reference, bundle: made.bundle };
}

interface World {
  readonly root: string;
  readonly storeDir: string;
  readonly trust: ReturnType<typeof writeVerifiedSigners>;
  readonly said: string[];
  readonly pins: Map<string, string | undefined>;
  readonly suites: FoundEvalSuite[];
  contextOf: (values?: OptionValues, env?: NodeJS.ProcessEnv) => CommandContext;
}

class ToneJudge {
  readonly kind = "judge";
}

function makeWorld(): World {
  const root = tempDir("agboss-holdout-mig-proj-");
  writeFileSync(join(root, "package.json"), '{"name":"proj"}');
  const storeDir = tempDir("agboss-holdout-mig-store-");
  const trust = writeVerifiedSigners(root);
  const said: string[] = [];
  const pins = new Map<string, string | undefined>();
  class SuiteAClass {
    readonly id = SUITE_A;
  }
  class SuiteBClass {
    readonly id = SUITE_B;
  }
  const suites: FoundEvalSuite[] = [
    { name: SUITE_A, suite: SuiteAClass, file: join(root, "eval-suites", "desk.eval-suite.ts") },
    { name: SUITE_B, suite: SuiteBClass, file: join(root, "eval-suites", "billing.eval-suite.ts") },
  ];
  mocks.loadCliApplication.mockResolvedValue(
    asFixture<CliApplication>({
      application: class App {
        readonly id = "app";
      },
      path: { file: join(root, "src", "app.application.ts"), from: "flag" },
      starts: [],
    }),
  );
  mocks.loadEvalSuites.mockResolvedValue(suites);
  mocks.checkEvalSuite.mockImplementation((_app: unknown, cls: unknown) => ({
    holdoutReference: cls === SuiteAClass ? pins.get(SUITE_A) : pins.get(SUITE_B),
    judges: cls === SuiteAClass ? [ToneJudge] : [],
  }));
  mocks.graphOf.mockResolvedValue({
    workflows: [{ name: "desk-workflow", nodes: [{ name: "lookup-agent" }] }],
    nameOf: new Map(),
  });
  const contextOf = (values: OptionValues = {}, env: NodeJS.ProcessEnv = {}): CommandContext =>
    asFixture<CommandContext>({
      command: "eval migrate-cases",
      values,
      positionals: ["migrate-cases"],
      json: false,
      io: {
        cwd: root,
        env,
        trustedEnv: env,
        stdinIsTTY: false,
        stdout: { write: () => true },
        stderr: { write: () => true },
        registerTypeScript: false,
      },
      say: (line: string) => {
        said.push(line);
      },
      warn: () => undefined,
    });
  return { root, storeDir, trust, said, pins, suites, contextOf };
}

async function caughtError(promise: Promise<unknown>): Promise<CliError | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error as CliError;
  }
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe("agboss eval migrate-cases --holdout-only option & flag guards", () => {
  it("rejects --out and --holdout-store when --holdout-only is not set", async () => {
    const world = makeWorld();

    const withOut = await caughtError(
      evalMigrateCasesCommand(
        world.contextOf({ suite: SUITE_A, transform: "t.ts", out: "out.jsonl" }),
      ),
    );
    const withStore = await caughtError(
      evalMigrateCasesCommand(
        world.contextOf({ suite: SUITE_A, transform: "t.ts", "holdout-store": world.storeDir }),
      ),
    );

    expect(withOut).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message:
        "--out and --holdout-store require --holdout-only — see agboss help eval migrate-cases",
    });
    expect(withStore).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message:
        "--out and --holdout-store require --holdout-only — see agboss help eval migrate-cases",
    });
  });

  it("requires --transform (or --rename / --rename-map) and requires non-empty --out unless --dry-run", async () => {
    const world = makeWorld();

    const noTransform = await caughtError(
      evalMigrateCasesCommand(
        world.contextOf({ suite: SUITE_A, "holdout-only": true, "dry-run": true }),
      ),
    );
    const noOut = await caughtError(
      migrateHoldoutCases(
        world.contextOf({ suite: SUITE_A, "holdout-only": true }),
        () => (r) => r,
      ),
    );
    const emptyOut = await caughtError(
      migrateHoldoutCases(
        world.contextOf({ suite: SUITE_A, "holdout-only": true, out: "   " }),
        () => (r) => r,
      ),
    );

    expect(noTransform).toMatchObject({ kind: "usage", code: "usage.missing-argument" });
    expect(noOut).toMatchObject({
      kind: "usage",
      code: "usage.missing-option",
      message:
        "option --out <file> is required with --holdout-only (or pass --dry-run) — see agboss help eval migrate-cases",
    });
    expect(emptyOut).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message: "--out must not be empty — see agboss help eval migrate-cases",
    });
  });

  it("rejects unsupported --out extension, symlink --out (single and multi-suite), and single-file --out when migrating multiple suites", async () => {
    const world = makeWorld();
    const first = await publishHoldoutSet(world.storeDir, world.trust, SUITE_A, [
      { name: "c1", input: "q1" },
    ]);
    const second = await publishHoldoutSet(world.storeDir, world.trust, SUITE_B, [
      { name: "c2", input: "q2" },
    ]);
    world.pins.set(SUITE_A, first.reference);
    world.pins.set(SUITE_B, second.reference);

    const badExt = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "holdout-store": world.storeDir,
          out: "out.txt",
        }),
        () => (r) => r,
      ),
    );
    expect(badExt).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message:
        "--out must end in .jsonl, .yaml or .yml (or name an existing directory) — see agboss help eval migrate-cases",
    });

    const realTarget = join(world.root, "real.jsonl");
    writeFileSync(realTarget, "");
    const linkOut = join(world.root, "link.jsonl");
    symlinkSync(realTarget, linkOut);
    const linked = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "holdout-store": world.storeDir,
          out: linkOut,
        }),
        () => (r) => r,
      ),
    );
    expect(linked).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message: "--out must not be a symbolic link — see agboss help eval migrate-cases",
    });

    const outDirWithLink = tempDir("agboss-holdout-outdir-link-");
    symlinkSync(realTarget, join(outDirWithLink, `${SUITE_A}.jsonl`));
    const dirWithLink = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "holdout-store": world.storeDir,
          out: outDirWithLink,
        }),
        () => (r) => r,
      ),
    );
    expect(dirWithLink).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message: "--out must not be a symbolic link — see agboss help eval migrate-cases",
    });

    // Multi-suite directory where the SECOND suite's output file is a symlink (checked before store read!)
    const multiOutDirWithSecondLink = tempDir("agboss-holdout-multi-link2-");
    symlinkSync(realTarget, join(multiOutDirWithSecondLink, `${SUITE_B}.jsonl`));
    const multiDirWithSecondLink = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          all: true,
          "holdout-only": true,
          out: multiOutDirWithSecondLink,
        }),
        () => (r) => r,
      ),
    );
    expect(multiDirWithSecondLink).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message: "--out must not be a symbolic link — see agboss help eval migrate-cases",
    });

    const multiSingleFile = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          all: true,
          "holdout-only": true,
          "holdout-store": world.storeDir,
          out: "combined.jsonl",
        }),
        () => (r) => r,
      ),
    );
    expect(multiSingleFile).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message:
        "--out must name a directory when migrating more than one suite's holdout — see agboss help eval migrate-cases",
    });

    const existingRegularFile = join(world.root, "existing-file");
    writeFileSync(existingRegularFile, "hello");
    const multiExistingFile = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          all: true,
          "holdout-only": true,
          "holdout-store": world.storeDir,
          out: existingRegularFile,
        }),
        () => (r) => r,
      ),
    );
    expect(multiExistingFile).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message:
        "--out must name a directory when migrating more than one suite's holdout — see agboss help eval migrate-cases",
    });
  });
});

describe("agboss eval migrate-cases --holdout-only verification & refusal invariants", () => {
  it("refuses with eval.migration-invalid when no selected suite pins a holdoutReference", async () => {
    const world = makeWorld();

    const single = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "dry-run": true,
          "holdout-store": world.storeDir,
        }),
        () => (r) => r,
      ),
    );
    const all = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          all: true,
          "holdout-only": true,
          "dry-run": true,
          "holdout-store": world.storeDir,
        }),
        () => (r) => r,
      ),
    );

    expect(single).toMatchObject({
      kind: "usage",
      code: "eval.migration-invalid",
      message: expect.stringContaining(`${SUITE_A}: the suite pins no holdoutReference`),
    });
    expect(all).toMatchObject({
      kind: "usage",
      code: "eval.migration-invalid",
      message: expect.stringContaining("no selected suite pins a holdoutReference"),
    });

    mocks.loadEvalSuites.mockResolvedValueOnce([]);
    const emptySuites = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          all: true,
          "holdout-only": true,
          "dry-run": true,
          "holdout-store": world.storeDir,
        }),
        () => (r) => r,
      ),
    );
    expect(emptySuites).toMatchObject({
      kind: "usage",
      code: "eval.migration-invalid",
      message: expect.stringContaining("no selected suite pins a holdoutReference"),
    });
  });

  it("fails closed with eval.holdout-unavailable (exit 8) on missing store, broken chain, unverified or retired reference, or tampered/unreadable bundle", async () => {
    const world = makeWorld();
    const published = await publishHoldoutSet(world.storeDir, world.trust, SUITE_A, [
      { name: `case-${CANARY}`, input: CANARY },
    ]);
    world.pins.set(SUITE_A, published.reference);

    // 1. No store
    const noStore = await caughtError(
      evalMigrateCasesCommand(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "dry-run": true,
          rename: "old-agent=lookup-agent",
        }),
      ),
    );
    expect(noStore).toMatchObject({
      kind: "eval-blocked",
      code: "eval.holdout-unavailable",
      message: expect.stringContaining("no-store"),
    });

    // 2. readChain throws -> store-failed
    mocks.storeOf.mockReturnValueOnce({
      readChain: () => Promise.reject(new Error("disk broken")),
      appendChain: () => Promise.resolve(),
      readBundle: () => Promise.resolve(undefined),
      writeBundle: () => Promise.resolve(),
    } satisfies HoldoutStore);
    const chainReadFail = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "dry-run": true,
          "holdout-store": world.storeDir,
        }),
        () => (r) => r,
      ),
    );
    expect(chainReadFail).toMatchObject({
      kind: "eval-blocked",
      code: "eval.holdout-unavailable",
      message: expect.stringContaining("store-failed"),
    });

    // 3. Pin not in force (unknown digest, and also with a rename to an unknown old suite)
    world.pins.set(SUITE_A, `holdout:sha256:${"a".repeat(64)}`);
    const unpinned = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "dry-run": true,
          "holdout-store": world.storeDir,
          rename: `absent-old-suite=${SUITE_A}`,
        }),
        () => (r) => r,
      ),
    );
    expect(unpinned).toMatchObject({
      kind: "eval-blocked",
      code: "eval.holdout-unavailable",
      message: expect.stringContaining("not a set the custodian signed and left in force"),
    });

    // 4. readBundle throws -> store-failed
    world.pins.set(SUITE_A, published.reference);
    const realStore = createFilesystemHoldoutStore(world.storeDir);
    mocks.storeOf.mockReturnValueOnce({
      readChain: () => realStore.readChain(),
      appendChain: (s, l) => realStore.appendChain(s, l),
      readBundle: () => Promise.reject(new Error("bundle read failed")),
      writeBundle: (d, t) => realStore.writeBundle(d, t),
    } satisfies HoldoutStore);
    const bundleReadFail = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "dry-run": true,
          "holdout-store": world.storeDir,
        }),
        () => (r) => r,
      ),
    );
    expect(bundleReadFail).toMatchObject({
      kind: "eval-blocked",
      code: "eval.holdout-unavailable",
      message: expect.stringContaining("store-failed"),
    });

    // 5. Tampered bundle text on disk
    const bundleFile = join(world.storeDir, "bundles", `${published.bundle.digest}.jsonl`);
    const originalBundle = readFileSync(bundleFile, "utf8");
    writeFileSync(bundleFile, originalBundle.replace(CANARY, "TAMPERED"));
    const tamperedBundle = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "dry-run": true,
          "holdout-store": world.storeDir,
        }),
        () => (r) => r,
      ),
    );
    expect(tamperedBundle).toMatchObject({
      kind: "eval-blocked",
      code: "eval.holdout-unavailable",
      message: expect.stringContaining("the stored set is not the one the custodian signed"),
    });
    expect(tamperedBundle?.message).not.toContain(CANARY);
    writeFileSync(bundleFile, originalBundle);

    // 6. Tampered chain record on disk
    const chainFile = join(world.storeDir, "chain", "0000000000.json");
    writeFileSync(chainFile, readFileSync(chainFile, "utf8").replace('"owed":0', '"owed":5'));
    const tamperedChain = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "dry-run": true,
          "holdout-store": world.storeDir,
        }),
        () => (r) => r,
      ),
    );
    expect(tamperedChain).toMatchObject({
      kind: "eval-blocked",
      code: "eval.holdout-unavailable",
      message: expect.stringContaining("the holdout's signed state does not verify"),
      advice: {
        nextCommand: "agboss holdout verify",
        details: { findings: expect.any(Array) as unknown },
      },
    });
    expect(tamperedChain?.message).not.toContain(CANARY);
  });

  it("reports class name only on throw, leaks no case names on duplicate or empty sets, and rolls back sealed trust files", async () => {
    const world = makeWorld();
    const published = await publishHoldoutSet(world.storeDir, world.trust, SUITE_A, [
      { name: `first-${CANARY}`, input: CANARY },
      { name: `second-${CANARY}`, input: "other" },
    ]);
    world.pins.set(SUITE_A, published.reference);
    const outFile = join(tempDir("agboss-holdout-out-"), "out.jsonl");

    const runWith = (transform: CaseTransform) =>
      caughtError(
        migrateHoldoutCases(
          world.contextOf({
            suite: SUITE_A,
            "holdout-only": true,
            "holdout-store": world.storeDir,
            out: outFile,
          }),
          () => transform,
        ),
      );

    // 1. Throwing transform with CANARY in both message and error.name
    const threw = await runWith(() => {
      const err = new TypeError(`failed on ${CANARY}`);
      err.name = CANARY;
      throw err;
    });
    expect(threw).toMatchObject({
      kind: "usage",
      code: "eval.migration-invalid",
      message: `${SUITE_A}: the transform threw TypeError — see agboss help eval migrate-cases`,
    });
    expect(threw?.message).not.toContain(CANARY);
    expect(existsSync(outFile)).toBe(false);

    // 2. Duplicate names after transform — NEVER names the duplicate hidden case names
    const duplicate = await runWith((record) => ({ ...record, name: `dup-${CANARY}` }));
    expect(duplicate).toMatchObject({
      kind: "usage",
      code: "eval.migration-invalid",
      message: `${SUITE_A}: the migration would leave duplicate case names in the holdout set — see agboss help eval migrate-cases`,
    });
    expect(duplicate?.message).not.toContain(CANARY);
    expect(existsSync(outFile)).toBe(false);

    // 3. Dropping every case leaves an empty holdout set — refused fail-closed
    const allDropped = await runWith(() => null);
    expect(allDropped).toMatchObject({
      kind: "usage",
      code: "eval.migration-invalid",
      message: `${SUITE_A}: the migrated holdout set is invalid (empty) — see agboss help eval migrate-cases`,
    });
    expect(existsSync(outFile)).toBe(false);

    // 4. Script tampering with gates.yaml / signers.jsonl during load or execution is rolled back
    const gatesBefore = readFileSync(join(world.root, "gates.yaml"), "utf8");
    const tamperedDuringLoad = await caughtError(
      migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "holdout-store": world.storeDir,
          out: outFile,
        }),
        () => {
          writeFileSync(join(world.root, "gates.yaml"), "forged: true\n");
          return (record) => record;
        },
      ),
    );
    expect(tamperedDuringLoad).toMatchObject({
      kind: "usage",
      code: "eval.migration-touched-approvals",
      message: expect.stringContaining("the transform changed the ledger"),
      advice: { hint: "a transform rewrites cases only; approvals are signed by a person" },
    });
    expect(readFileSync(join(world.root, "gates.yaml"), "utf8")).toBe(gatesBefore);

    const tamperedDuringRun = await runWith((record) => {
      writeFileSync(join(world.root, "gates.yaml"), "forged: true\n");
      return { ...record, input: "updated" };
    });
    expect(tamperedDuringRun).toMatchObject({
      kind: "usage",
      code: "eval.migration-touched-approvals",
    });
    expect(readFileSync(join(world.root, "gates.yaml"), "utf8")).toBe(gatesBefore);
    expect(existsSync(outFile)).toBe(false);
  });
});

describe("agboss eval migrate-cases --holdout-only opaque reporting, semantic detection & 0600 output", () => {
  it("reports rewritten, renamed and dropped cases strictly by opaque h-… ids with semantic parts, supports --dry-run, JSONL, YAML and multi-suite directory --out at mode 0600", async () => {
    const world = makeWorld();
    const longLine = "v2 unwrapped long text ".repeat(6);
    const recordsA: Record<string, unknown>[] = [
      { name: `a-keep-${CANARY}`, input: "same" },
      { name: `b-struct-null-${CANARY}`, tags: null, turns: [{ input: "t1" }] },
      { name: `c-struct-undef-${CANARY}`, input: 1 },
      {
        name: `d-turn-pauses-${CANARY}`,
        turns: ["raw", null, [], { input: "hi" }, { input: "bye", pauses: [{ kind: "approve" }] }],
      },
      {
        name: `e-root-pauses-${CANARY}`,
        pauses: [{ kind: "root-a" }],
        turns: [
          { input: "first" },
          { input: "hi", pauses: [{ kind: "same" }], tools: { required: ["a"] } },
        ],
        expected: { answer: CANARY },
      },
      { name: `f-ren-${CANARY}`, input: "move" },
      { name: `g-drop-${CANARY}`, input: "remove" },
    ];
    const pubA = await publishHoldoutSet(world.storeDir, world.trust, SUITE_A, recordsA);
    world.pins.set(SUITE_A, pubA.reference);

    const idOf = (record: Record<string, unknown>): string =>
      caseIdOf(sha256Hex(canonicalJson(record)));

    const seenSites: RecordSite[] = [];
    const transform: CaseTransform = (record, site) => {
      seenSites.push(site);
      if (record.name === `a-keep-${CANARY}`) return record;
      if (record.name === `b-struct-null-${CANARY}`)
        return { name: record.name, turns: [{ input: "t1" }, { input: longLine }] };
      if (record.name === `c-struct-undef-${CANARY}`)
        return { name: record.name, tags: undefined, input: 2 };
      if (record.name === `d-turn-pauses-${CANARY}`)
        return {
          name: record.name,
          turns: ["raw", null, [], { input: "hi" }, { input: "bye", pauses: [{ kind: "reject" }] }],
        };
      if (record.name === `e-root-pauses-${CANARY}`)
        return {
          ...record,
          pauses: [{ kind: "root-b" }],
          tags: ["vip"],
          turns: [
            { input: "first" },
            { input: "hi", pauses: [{ kind: "same" }], tools: { required: ["b"] } },
          ],
          expected: { answer: "updated" },
        };
      if (record.name === `f-ren-${CANARY}`) return { ...record, name: `f-ren-v2-${CANARY}` };
      return null;
    };

    // 1. Dry-run writes nothing (even when --out is given), omits `after`, checks sites and exact output lines
    const dryOutFile = join(tempDir("agboss-holdout-dry-"), "dry.JSONL");
    const dryOutcome = await migrateHoldoutCases(
      world.contextOf({
        suite: SUITE_A,
        "holdout-only": true,
        "dry-run": true,
        "holdout-store": world.storeDir,
        out: dryOutFile,
      }),
      () => transform,
    );
    expect(existsSync(dryOutFile)).toBe(false);
    expect(seenSites).toEqual(
      recordsA.map((_, index) => ({ suite: SUITE_A, dataset: pubA.reference, index })),
    );
    const dryResult = dryOutcome.result as MigrateCasesResult;
    expect(dryOutcome.modified).toStrictEqual([]);
    expect(dryResult.dryRun).toBe(true);
    expect(dryResult.inlineSuites).toStrictEqual([]);
    expect(dryResult.renames).toStrictEqual([]);
    expect(dryResult.datasets).toStrictEqual([
      {
        suite: SUITE_A,
        dataset: pubA.reference,
        records: 7,
        unchanged: 1,
        written: false,
      },
    ]);
    expect(dryResult.needsSignature).toBe(6);
    expect(dryResult.cases.every((one) => !("after" in one))).toBe(true);
    expect(world.said.at(-1)).toBe(
      "6 hidden items would be migrated (unsigned): re-run with --out <file>, then publish with agboss holdout rotate --replace",
    );
    expect(JSON.stringify(dryResult) + world.said.join("\n")).not.toContain(CANARY);

    // 2. Write JSONL with mode 0600 (creating nested parent dirs recursively)
    world.said.length = 0;
    const outDir = tempDir("agboss-holdout-write-");
    const jsonlOut = join(outDir, "a", "b", "migrated.JSONL");

    const writtenOutcome = await migrateHoldoutCases(
      world.contextOf(
        {
          suite: SUITE_A,
          "holdout-only": true,
          out: jsonlOut,
        },
        { AGBOSS_HOLDOUT_STORE: world.storeDir },
      ),
      () => transform,
    );
    const result = writtenOutcome.result as MigrateCasesResult;
    expect(writtenOutcome.modified).toStrictEqual([jsonlOut]);
    expect(statSync(jsonlOut).mode & 0o777).toBe(0o600);
    // Strict JSONL check: every non-empty line parses as JSON (never YAML)
    const rawJsonlLines = readFileSync(jsonlOut, "utf8").trim().split("\n");
    expect(rawJsonlLines).toHaveLength(6);
    expect(rawJsonlLines.every((line) => line.startsWith("{"))).toBe(true);

    const id1 = idOf(recordsA[1] ?? {});
    const id2 = idOf(recordsA[2] ?? {});
    const id3 = idOf(recordsA[3] ?? {});
    const id4 = idOf(recordsA[4] ?? {});
    const id5 = idOf(recordsA[5] ?? {});
    const id6 = idOf(recordsA[6] ?? {});
    const renamedAfterId = idOf({ name: `f-ren-v2-${CANARY}`, input: "move" });

    expect(result).toStrictEqual({
      dryRun: false,
      datasets: [
        {
          suite: SUITE_A,
          dataset: pubA.reference,
          records: 7,
          unchanged: 1,
          written: true,
        },
      ],
      cases: [
        {
          item: `case:${SUITE_A}/${id4}`,
          change: "rewritten",
          fields: ["expected", "pauses", "tags", "turns"],
          before: ItemState.Approved,
          after: ItemState.Stale,
          needsSignature: true,
          semantic: ["expected", "pauses", "tags", "turnTools"],
        },
        {
          item: `case:${SUITE_A}/${id5}`,
          to: `case:${SUITE_A}/${renamedAfterId}`,
          change: "renamed",
          fields: ["name"],
          before: ItemState.Approved,
          after: ItemState.Draft,
          needsSignature: true,
        },
        {
          item: `case:${SUITE_A}/${id6}`,
          change: "dropped",
          fields: [],
          before: ItemState.Approved,
          after: ItemState.Orphaned,
          needsSignature: true,
        },
        {
          item: `case:${SUITE_A}/${id2}`,
          change: "rewritten",
          fields: ["input"],
          before: ItemState.Approved,
          after: ItemState.Stale,
          needsSignature: true,
        },
        {
          item: `case:${SUITE_A}/${id1}`,
          change: "rewritten",
          fields: ["turns"],
          before: ItemState.Approved,
          after: ItemState.Stale,
          needsSignature: true,
        },
        {
          item: `case:${SUITE_A}/${id3}`,
          change: "rewritten",
          fields: ["turns"],
          before: ItemState.Approved,
          after: ItemState.Stale,
          needsSignature: true,
          semantic: ["pauses"],
        },
      ],
      inlineSuites: [],
      renames: [],
      needsSignature: 6,
      approvalsUntouched: true,
    });
    expect(world.said).toEqual([
      `${SUITE_A}: ${pubA.reference}: 6 of 7 records changed`,
      `rewritten: case:${SUITE_A}/${id4} [expected, pauses, tags, turns] semantic: expected, pauses, tags, turnTools`,
      `renamed: case:${SUITE_A}/${id5} → case:${SUITE_A}/${renamedAfterId} [name]`,
      `dropped: case:${SUITE_A}/${id6} []`,
      `rewritten: case:${SUITE_A}/${id2} [input]`,
      `rewritten: case:${SUITE_A}/${id1} [turns]`,
      `rewritten: case:${SUITE_A}/${id3} [turns] semantic: pauses`,
      "wrote unsigned migrated holdout (6 changed): publish and sign with agboss holdout rotate --replace",
    ]);
    expect(JSON.stringify(result) + world.said.join("\n")).not.toContain(CANARY);
    expect(canarySweep([world.root], [CANARY], world.root)).toEqual([]);

    // 3. Overwrite 0644 file back to 0600, write YAML (.yaml and .yml) with unwrapped long lines, and single-suite dir
    chmodSync(jsonlOut, 0o644);
    await migrateHoldoutCases(
      world.contextOf({
        suite: SUITE_A,
        "holdout-only": true,
        "holdout-store": world.storeDir,
        out: jsonlOut,
      }),
      () => transform,
    );
    expect(statSync(jsonlOut).mode & 0o777).toBe(0o600);

    for (const ext of ["yaml", "yml"] as const) {
      const yamlOut = join(outDir, `migrated.${ext}`);
      await migrateHoldoutCases(
        world.contextOf({
          suite: SUITE_A,
          "holdout-only": true,
          "holdout-store": world.storeDir,
          out: yamlOut,
        }),
        () => transform,
      );
      expect(statSync(yamlOut).mode & 0o777).toBe(0o600);
      const yamlText = readFileSync(yamlOut, "utf8");
      expect(yamlText.startsWith("- ")).toBe(true);
      expect(yamlText.split("\n").some((line) => line.includes(longLine))).toBe(true);
      const parsedYaml = parseDatasetRecords(yamlOut, yamlText);
      expect("records" in parsedYaml && parsedYaml.records).toHaveLength(6);
    }

    const singleSuiteDir = join(outDir, "single-dir");
    mkdirSync(singleSuiteDir, { recursive: true });
    const singleDirOutcome = await migrateHoldoutCases(
      world.contextOf({
        suite: SUITE_A,
        "holdout-only": true,
        "holdout-store": world.storeDir,
        out: singleSuiteDir,
      }),
      () => transform,
    );
    const singleDirFile = join(singleSuiteDir, `${SUITE_A}.jsonl`);
    expect(singleDirOutcome.modified).toStrictEqual([singleDirFile]);
    expect(statSync(singleDirFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(singleDirFile, "utf8").startsWith("{")).toBe(true);

    // 4. Multi-suite migration writing <dir>/<suite>.jsonl files (JSONL, mode 0600)
    const pubB = await publishHoldoutSet(world.storeDir, world.trust, SUITE_B, [
      { name: "b1", input: { v: 1 } },
    ]);
    world.pins.set(SUITE_B, pubB.reference);
    const multiDir = join(outDir, "multi-out");
    const multiOutcome = await migrateHoldoutCases(
      world.contextOf({
        all: true,
        "holdout-only": true,
        "holdout-store": world.storeDir,
        out: multiDir,
      }),
      () => (record) => ({ ...record, migrated: true }),
    );
    const fileA = join(multiDir, `${SUITE_A}.jsonl`);
    const fileB = join(multiDir, `${SUITE_B}.jsonl`);
    expect(multiOutcome.modified).toStrictEqual([fileA, fileB]);
    expect(statSync(fileA).mode & 0o777).toBe(0o600);
    expect(statSync(fileB).mode & 0o777).toBe(0o600);
    expect(readFileSync(fileA, "utf8").startsWith("{")).toBe(true);
    expect(readFileSync(fileB, "utf8").startsWith("{")).toBe(true);
  });

  it("resolves suite and judge renames via --rename and prints exact summary lines for dry-run vs written 0-change runs", async () => {
    const world = makeWorld();
    const pubOld = await publishHoldoutSet(world.storeDir, world.trust, "legacy-desk-eval-suite", [
      { name: `legacy-${CANARY}`, input: "unchanged" },
    ]);
    world.pins.set(SUITE_A, pubOld.reference);

    const dryUnchanged = await evalMigrateCasesCommand(
      world.contextOf({
        suite: SUITE_A,
        "holdout-only": true,
        "dry-run": true,
        "holdout-store": world.storeDir,
        rename: [`legacy-desk-eval-suite=${SUITE_A}`, "old-tone-judge=ToneJudge"],
      }),
    );
    expect((dryUnchanged.result as MigrateCasesResult).renames).toStrictEqual([
      { from: "legacy-desk-eval-suite", to: SUITE_A, kind: "suite", files: [] },
      { from: "old-tone-judge", to: "ToneJudge", kind: "judge", files: [] },
    ]);
    expect(world.said).toEqual([
      `${SUITE_A}: ${pubOld.reference}: 0 of 1 records changed`,
      `rename suite: legacy-desk-eval-suite → ${SUITE_A}`,
      "rename judge: old-tone-judge → ToneJudge",
      "nothing to migrate: no hidden record changed",
    ]);

    world.said.length = 0;
    const outFile = join(tempDir("agboss-holdout-renamed-suite-"), "desk.jsonl");
    const written = await evalMigrateCasesCommand(
      world.contextOf({
        suite: SUITE_A,
        "holdout-only": true,
        "holdout-store": world.storeDir,
        rename: `legacy-desk-eval-suite=${SUITE_A}`,
        out: outFile,
      }),
    );
    expect(written.modified).toStrictEqual([outFile]);
    expect(statSync(outFile).mode & 0o777).toBe(0o600);
    expect(world.said).toEqual([
      `${SUITE_A}: ${pubOld.reference}: 0 of 1 records changed`,
      `rename suite: legacy-desk-eval-suite → ${SUITE_A}`,
      "wrote unsigned migrated holdout (0 changed): publish and sign with agboss holdout rotate --replace",
    ]);
    expect(world.said.join("\n")).not.toContain(CANARY);
  });
});
