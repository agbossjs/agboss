import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Budget, BudgetPeriod, BudgetScope, type BudgetHandler } from "../../src/budgets/budget.js";
import { usd, type Usd, days } from "../../src/units/index.js";
import { Application } from "../../src/application/application.js";
import { applicationOf, type AssembledApplication } from "../../src/application/assemble.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { Agent, Workflow, WorkflowFinish, WorkflowStart, inline, Ttl } from "../../src/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { onStart } from "../helpers/flow.js";
import { frameworkPackageJson } from "../../src/package-json.js";
import { attestationOf } from "../../src/manifest/attestation.js";
import { manifestHashOf, runtimeArtifactDigestOf } from "../../src/manifest/manifest-hash.js";
import { inventoryOf } from "../../src/manifest/inventory.js";
import { profileKeyOf, profileManifestOf } from "../../src/manifest/manifest-profile.js";
import {
  MANIFEST_FILE,
  MANIFEST_FORMAT_VERSION,
  type BuildManifest,
  type BuildManifestBody,
  type PackageProvenance,
} from "../../src/manifest/manifest-types.js";
import { generateKeyPairSync } from "node:crypto";
import { lineOfPublicKey, publicKeyOfNode } from "../../src/trust/ssh-key.js";
import { SignerRole, cutoffDigestOf, registryRecordHash } from "../../src/trust/registry.js";
import { TestRegistry, must, softwareSigner } from "../trust/support.js";

@Agent({
  name: "support-agent",
  description: "Supports",
  prompt: inline("Help the customer."),
  model: "test/support-2025-01-31",
})
class SupportAgent {}

@WorkflowStart({ name: "help-workflow-start", description: "Ask", input: WorkflowStartTextDto })
export class HelpStart {}

@WorkflowFinish({
  name: "helped-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class HelpedFinish {}

@Workflow({
  name: "help-workflow",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { temperature: 0, maxTokens: 4096 } },
  flow: [onStart(HelpStart).toAgent(SupportAgent).toFinish(HelpedFinish)],
})
class HelpWorkflow {}

@Budget({
  name: "help-application-budget",
  scope: BudgetScope.Application,
  period: BudgetPeriod.Day,
})
class HelpApplicationBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(10);
  }
}

@Budget({ name: "help-execution-budget", scope: BudgetScope.Execution })
class HelpExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}

@Application({
  name: "help-application",
  version: "1.0.0",
  workflows: [HelpWorkflow],
  budgets: [HelpApplicationBudget, HelpExecutionBudget],
})
export class HelpApplication {}

export const assembledHelp = (): Promise<AssembledApplication> => applicationOf(HelpApplication);

/** A build directory: one compiled file, the manifest of `assembled` and, when asked, its attestation. */
export interface BuiltDirectory {
  readonly directory: string;
  readonly manifest: BuildManifest;
  readonly registryText: string;
  readonly genesisHash: string;
  /** What an operator pins: the root, the registry's own copy and its sequence. */
  readonly pin: NodeJS.ProcessEnv;
}

interface SealOptions {
  readonly retire?: "after-signing" | "before-signing";
  readonly attest?: boolean;
  readonly attested?: readonly string[];
  readonly attestSequence?: number;
  readonly provenance?: PackageProvenance;
}

export async function builtDirectory(
  assembled: AssembledApplication,
  options: SealOptions & { readonly code?: string } = {},
): Promise<BuiltDirectory> {
  const directory = await mkdtemp(path.join(tmpdir(), "agboss-build-"));
  await mkdir(path.join(directory, "dist"));
  await writeFile(
    path.join(directory, "dist", "main.js"),
    options.code ?? "export const main = 1;\n",
  );
  return sealedDirectory(assembled, directory, options);
}

/** The files of `directory` sealed as the build of `assembled`: its manifest and the signers' registry written beside them. */
export async function sealedDirectory(
  assembled: AssembledApplication,
  directory: string,
  options: SealOptions = {},
): Promise<BuiltDirectory> {
  const files = await inventoryOf(directory);
  const key = profileKeyOf(assembled);
  const body: BuildManifestBody = {
    formatVersion: MANIFEST_FORMAT_VERSION,
    coreVersion: (frameworkPackageJson() as { version: string }).version,
    lockfileDigest: "lock",
    tsconfigDigest: "",
    sourceDigests: {},
    files,
    runtimeArtifactDigest: runtimeArtifactDigestOf(files),
    policyAttestedProfiles: options.attested ?? [key],
    profiles: { [key]: profileManifestOf(assembled) },
    packageProvenance: options.provenance ?? null,
  };
  const approver = softwareSigner("approver");
  const registry = new TestRegistry(approver);
  const pair = generateKeyPairSync("ed25519");
  const attesterKey = publicKeyOfNode(pair.publicKey);
  registry.append(approver, {
    op: "add",
    signer: {
      id: "ci",
      publicKey: lineOfPublicKey(attesterKey),
      role: SignerRole.Attester,
      kind: "ssh-key",
    },
    timestamp: "2026-01-02T00:00:00Z",
  });
  const attesterEntry = {
    id: "ci",
    publicKey: lineOfPublicKey(attesterKey),
    role: SignerRole.Attester,
    kind: "ssh-key",
  } as const;
  const retire = (): void => {
    registry.append(approver, {
      op: "retire",
      signer: attesterEntry,
      timestamp: "2026-01-03T00:00:00Z",
      ledgerCutoffDigest: cutoffDigestOf([]),
    });
  };
  if (options.retire === "before-signing") retire();
  const manifest: BuildManifest =
    options.attest === false
      ? body
      : {
          ...body,
          attestation: attestationOf(
            body,
            { privateKey: pair.privateKey, publicKey: attesterKey },
            {
              genesisHash: registry.genesisHash,
              sequence: options.attestSequence ?? registry.records.length - 1,
            },
          ),
        };
  if (options.retire === "after-signing") retire();
  await writeFile(path.join(directory, MANIFEST_FILE), JSON.stringify(manifest));
  await writeFile(path.join(directory, "signers.jsonl"), registry.text);
  return {
    directory,
    manifest,
    registryText: registry.text,
    genesisHash: registry.genesisHash,
    pin: {
      AGBOSS_SIGNERS_ROOT: registry.genesisHash,
      AGBOSS_SIGNERS_PATH: path.join(directory, "signers.jsonl"),
      AGBOSS_SIGNERS_CHECKPOINT: `${String(registry.records.length - 1)}:${registryRecordHash(must(registry.records[registry.records.length - 1]))}`,
    },
  };
}

export { manifestHashOf };
