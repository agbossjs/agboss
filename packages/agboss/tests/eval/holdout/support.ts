import { asFixture } from "../../helpers/as-fixture.js";
import { createHash } from "node:crypto";
import {
  appendHoldoutRecord,
  bundleOfRecords,
  custodianPayloadOf,
  HOLDOUT_NAMESPACE,
  HoldoutStoreError,
  holdoutReferenceOf,
  type ChainAccess,
  type CustodianChange,
  type HoldoutBundle,
  type HoldoutSigner,
  type HoldoutPayload,
  type HoldoutRecord,
  type HoldoutState,
  type HoldoutStore,
  holdoutRecordOf,
  holdoutTextToSign,
} from "../../../src/eval/holdout/index.js";
import type { SigningMode } from "../../../src/trust/ledger.js";
import { SignerRole, type VerifiedRegistry } from "../../../src/trust/registry.js";
import { verifyRegistry } from "../../../src/trust/registry-verify.js";
import {
  TestRegistry,
  hardwareSigner,
  must,
  softwareSigner,
  type TestSigner,
} from "../../trust/support.js";

/** A store in memory with the store contract's rules: a place in the chain is taken once, a set is kept under its digest. */
export class MemoryStore implements HoldoutStore {
  readonly bundles = new Map<string, string>();
  readonly chain: string[] = [];
  reads: string[] = [];
  async readBundle(digest: string): Promise<string | undefined> {
    this.reads.push(`bundle:${digest}`);
    return this.bundles.get(digest);
  }
  async writeBundle(digest: string, text: string): Promise<void> {
    if (createHash("sha256").update(text).digest("hex") !== digest)
      throw new HoldoutStoreError({ reason: "corrupt" });
    this.bundles.set(digest, text);
  }
  async readChain(): Promise<string> {
    this.reads.push("chain");
    return this.chain.length === 0 ? "" : `${this.chain.join("\n")}\n`;
  }
  async appendChain(seq: number, line: string): Promise<void> {
    if (seq !== this.chain.length) throw new HoldoutStoreError({ reason: "conflict" });
    this.chain.push(line);
  }
}

/** The people and keys of a project with a holdout. */
export interface World {
  readonly store: MemoryStore;
  readonly registry: VerifiedRegistry;
  readonly mode: SigningMode;
  readonly approver: TestSigner;
  readonly custodian: TestSigner;
  readonly attester: TestSigner;
  readonly signerOf: (who: TestSigner) => HoldoutSigner;
  readonly access: ChainAccess;
  readonly registryText: string;
  readonly testRegistry: TestRegistry;
}

/** A signer of the registry as the holdout's code takes one. */
export const holdoutSignerOf = (who: TestSigner): HoldoutSigner => ({
  fingerprint: who.key.fingerprint,
  sign: (text) => who.sign(text, HOLDOUT_NAMESPACE),
});

/** A registry of one approver, one custodian and one attester; hardware keys all through when the mode is `hardware`. */
export function worldOf(mode: SigningMode = "ssh-key", now = "2026-12-10T10:00:00.000Z"): World {
  const make = mode === "hardware" ? hardwareSigner : softwareSigner;
  const approver = make("approver");
  const custodian = make("custodian");
  const attester = softwareSigner("ci");
  const testRegistry = new TestRegistry(approver);
  testRegistry.add(approver, custodian, SignerRole.Custodian);
  testRegistry.add(approver, attester, SignerRole.Attester);
  const registry = verifyRegistry(
    testRegistry.text,
    { genesisHash: testRegistry.genesisHash },
    mode,
  );
  const store = new MemoryStore();
  const world = {
    store,
    registry,
    mode,
    approver,
    custodian,
    attester,
    signerOf: holdoutSignerOf,
    testRegistry,
    registryText: testRegistry.text,
    access: { store, registry, mode, now: () => new Date(now) },
  };
  return world;
}

/** A case record. */
export const caseOf = (
  name: string,
  extra: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> => ({
  name,
  input: `question of ${name}`,
  ...extra,
});

/** A set of case records, made. */
export const bundleOf = (...records: readonly Record<string, unknown>[]): HoldoutBundle => {
  const made = bundleOfRecords(records);
  if (!("bundle" in made)) throw new Error("a bundle");
  return made.bundle;
};

/** The custodian signs a change of the set; the set is stored first. */
export async function change(
  world: World,
  change: (
    | Omit<Exclude<CustodianChange, { kind: "burn" }>, "reference">
    | Omit<Extract<CustodianChange, { kind: "burn" }>, "reference">
  ) & { readonly reference?: string },
  who: TestSigner = world.custodian,
  access: ChainAccess = world.access,
): Promise<{ readonly record: HoldoutRecord; readonly state: HoldoutState }> {
  const bundle = change.kind === "burn" ? change.remaining : change.bundle;
  await world.store.writeBundle(bundle.digest, bundle.text);
  const reference = change.reference ?? holdoutReferenceOf(bundle.digest);
  return appendHoldoutRecord(access, holdoutSignerOf(who), (state, place) =>
    custodianPayloadOf(state, { ...change, reference }, place),
  );
}

/** The CI environment of a protected release. */
export const PROTECTED_ENV: NodeJS.ProcessEnv = {
  CI: "true",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF_PROTECTED: "true",
};

export { must };

/**
 * A line of a chain made by hand on top of the lines `before`: a publication (or an open query with `kind: "query"`), `patch` laid
 * over it, signed by `by` in `namespace`. The way an attack is made: one defect in a record that is otherwise valid.
 */
export function lineOf(
  world: World,
  before: readonly string[],
  patch: Record<string, unknown> = {},
  how: {
    readonly by?: TestSigner;
    readonly namespace?: string;
    readonly kind?: "custodian" | "query";
  } = {},
): string {
  const by = how.by ?? world.custodian;
  const last = before.length === 0 ? undefined : (JSON.parse(must(before.at(-1))) as HoldoutRecord);
  const base = {
    seq: before.length,
    previousRecordId: last?.recordId ?? null,
    registryGenesisHash: world.registry.genesisHash,
    signer: by.key.fingerprint,
    timestamp: "2026-12-01T00:00:00.000Z",
    suite: "desk-eval-suite",
  };
  const reference = holdoutReferenceOf("1".repeat(64));
  const body =
    (how.kind ?? "custodian") === "custodian"
      ? {
          ...base,
          kind: "publish",
          holdoutReference: reference,
          items: [{ id: "h-a", surfaceHash: "s-a" }],
          retires: [],
          owed: 0,
        }
      : {
          ...base,
          kind: "query",
          phase: "open",
          queryId: "q1",
          month: "2026-12",
          holdoutReference: reference,
          holdoutJudgeHash: "j",
        };
  const payload = asFixture<HoldoutPayload>({ ...body, ...patch });
  return JSON.stringify(
    holdoutRecordOf(
      payload,
      by.sign(holdoutTextToSign(payload), how.namespace ?? HOLDOUT_NAMESPACE),
    ),
  );
}

export { hardwareSigner, softwareSigner, TestRegistry };
export type { TestSigner };
