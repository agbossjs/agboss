/**
 * #398 PR 4, #1464: `agboss check --against <path>` (repeatable) — the compatibility layer: the application's
 * declared contracts against the `describe --json` snapshots of other builds, read from disk: an
 * incompatible schema or a missing target with its blast radius (exit 6), a compatible neighbour passes, a file that is not a
 * snapshot is `federation.snapshot-schema`.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";

const SHOP = fixture("../federation/fixtures/shop.application.ts");
const COMPATIBLE = fixture("../federation/fixtures/compatible-billing.workflow.ts");
const CHANGED = fixture("../federation/fixtures/changed-billing.workflow.ts");

/** Each case runs `agboss describe` plus one or more full `agboss check` / `agboss gate run` passes (>30 s on CI). */
const CHECK_TIMEOUT = 120_000;

interface CheckResult {
  readonly checks: readonly string[];
  readonly problems: readonly {
    file: string;
    code: string;
    message: string;
    blastRadius?: readonly unknown[];
  }[];
}

/** A folder holding the shop's `describe --json` snapshot, as a neighbour would publish it. */
async function snapshotsDir(): Promise<string> {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-federation-"));
  const described = await agboss(["describe", "--application", SHOP, "--json"], cwd);
  expect(described.code).toBe(0);
  mkdirSync(join(cwd, "snapshots"));
  writeFileSync(join(cwd, "snapshots", "shop.json"), described.stdout);
  return cwd;
}

describe("agboss check --against (layer 2: compatibility)", () => {
  it(
    "a contract changed under its consumer: each incompatibility with its blast radius, exit 6",
    async () => {
      const cwd = await snapshotsDir();

      const call = await agboss(
        ["check", "--against", "snapshots", "--application", CHANGED, "--json"],
        cwd,
      );

      expect(call.code).toBe(6);
      const result = envelope(call).result as CheckResult;
      expect(result.checks).toContain("compatibility");
      expect(result.problems).toEqual([
        {
          file: join("snapshots", "shop.json"),
          code: "federation.incompatible-schema",
          message:
            'shop-kb-application › billing-desk-a2a-agent → billing-application › billing-workflow-start: input StrictBillingQuestionDto: field "invoiceNumber" is now required; the sender does not send it — affects shop-kb-application › quote-workflow (ask-billing-tool)',
          blastRadius: [
            {
              application: "shop-kb-application",
              workflow: "quote-workflow",
              tool: "ask-billing-tool",
            },
          ],
        },
        expect.objectContaining({
          code: "federation.incompatible-schema",
          message: expect.stringContaining('field "answer" is now required'),
        }),
      ]);
    },
    CHECK_TIMEOUT,
  );

  it(
    "#812 AC2: describe --json lists a foreign @A2AAgent as foreign; --against skips it",
    async () => {
      const cwd = await snapshotsDir();
      const described = await agboss(["describe", "--application", SHOP, "--json"], cwd);
      const { imports } = (
        envelope(described).result as {
          application: { contracts: { imports: readonly Record<string, unknown>[] } };
        }
      ).application.contracts;

      const passed = await agboss(
        ["check", "--against", "snapshots", "--application", COMPATIBLE, "--json"],
        cwd,
      );

      expect(imports.filter((contract) => contract.foreign === true)).toEqual([
        expect.objectContaining({ client: "weather-a2a-agent", target: null }),
        expect.objectContaining({ client: "oracle-a2a-agent", input: null, output: null }),
      ]);
      expect(passed.code).toBe(0);
      expect((envelope(passed).result as CheckResult).problems).toEqual([]);
    },
    CHECK_TIMEOUT,
  );

  it(
    "a neighbour that agrees passes; a file that is not a snapshot is a problem of its own",
    async () => {
      const cwd = await snapshotsDir();
      writeFileSync(join(cwd, "notes.json"), JSON.stringify({ schema: 1, command: "check" }));

      const passed = await agboss(
        ["check", "--against", "snapshots", "--application", COMPATIBLE],
        cwd,
      );
      const invalid = await agboss(
        [
          "check",
          "--against",
          "notes.json",
          "--against",
          "missing",
          "--application",
          COMPATIBLE,
          "--json",
        ],
        cwd,
      );

      expect(passed.code).toBe(0);
      expect(passed.stdout).toContain(
        "compatibility: 2 applications, 1 consumed contract compared",
      );
      expect(invalid.code).toBe(6);
      expect((envelope(invalid).result as CheckResult).problems).toEqual([
        expect.objectContaining({ file: "notes.json", code: "federation.snapshot-schema" }),
        { file: "missing", code: "federation.snapshot-schema", message: "no such file or folder" },
      ]);
    },
    CHECK_TIMEOUT,
  );

  it(
    "--against is a repeatable string option: a path after it is its value, a stray path is a usage error, exit 2",
    async () => {
      const cwd = await snapshotsDir();

      const stray = await agboss(["check", "snapshots", "--application", COMPATIBLE], cwd);
      const bare = await agboss(["check", "--against", "--application", COMPATIBLE], cwd);
      const twice = await agboss(
        [
          "check",
          "--against",
          join("snapshots", "shop.json"),
          "--against",
          "snapshots",
          "--application",
          COMPATIBLE,
          "--json",
        ],
        cwd,
      );

      expect(stray.code).toBe(2);
      expect(stray.stderr).toContain('unexpected argument "snapshots"');
      expect(bare.code).toBe(2);
      expect(bare.stderr).toContain("option --against needs a value");
      expect(twice.code, twice.stderr).toBe(6);
      expect((envelope(twice).result as CheckResult).problems).toEqual([
        expect.objectContaining({ code: "federation.duplicate-application" }),
      ]);
    },
    CHECK_TIMEOUT,
  );
});

describe("agboss gate run: the compatibility stage of gates.yaml (#1464)", () => {
  const POLICY = `compatibility: { warnings: error, against: [snapshots] }
gates:
  pull-request: {}
`;
  const stages = (call: Awaited<ReturnType<typeof agboss>>) =>
    (
      envelope(call).result as {
        stages: readonly { stage: string; status: string; exitCode: number }[];
      }
    ).stages;

  it(
    "compares the source with compatibility.against after the language: an incompatibility is exit 6",
    async () => {
      const cwd = await snapshotsDir();
      writeFileSync(join(cwd, "gates.yaml"), POLICY);

      const call = await agboss(
        ["gate", "run", "pull-request", "--application", CHANGED, "--json"],
        cwd,
      );

      expect(call.code, call.stderr).toBe(6);
      expect(stages(call)).toEqual([
        { stage: "language", status: "passed", exitCode: 0 },
        { stage: "compatibility", status: "failed", exitCode: 6 },
      ]);
      expect(envelope(call)).toMatchObject({ error: { code: "check.incompatible" } });
    },
    CHECK_TIMEOUT,
  );

  it(
    "a compatible neighbour passes the stage, and the gate goes on",
    async () => {
      const cwd = await snapshotsDir();
      writeFileSync(join(cwd, "gates.yaml"), POLICY);

      const call = await agboss(
        ["gate", "run", "pull-request", "--application", COMPATIBLE, "--json"],
        cwd,
      );

      expect(call.code, call.stderr).toBe(0);
      expect(stages(call).map((one) => one.stage)).toEqual(["language", "compatibility", "gate"]);
    },
    CHECK_TIMEOUT,
  );

  it(
    "a policy with no against has no such stage",
    async () => {
      const cwd = await snapshotsDir();
      writeFileSync(
        join(cwd, "gates.yaml"),
        "compatibility: { warnings: error }\ngates:\n  pull-request: {}\n",
      );

      const call = await agboss(
        ["gate", "run", "pull-request", "--application", COMPATIBLE, "--json"],
        cwd,
      );

      expect(call.code, call.stderr).toBe(0);
      expect(stages(call).map((one) => one.stage)).toEqual(["language", "gate"]);
    },
    CHECK_TIMEOUT,
  );
});
