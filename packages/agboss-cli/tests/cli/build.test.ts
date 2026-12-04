/**
 * #1461 (ADR-0042) — `agboss build` writes the build manifest of flow-patterns' desk application: the
 * source digest of every component, the compiler options and lockfile digests, the file inventory of the
 * output directory and, for the profile, the configuration hash of each workflow, its models and prompts.
 * It signs nothing (the gate attests), reads no network and prints no value of the environment.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { attestedProfilesOf } from "../../src/build.js";
import { agboss, envelope } from "./agboss.js";

const FLOW_PATTERNS = fileURLToPath(
  new URL("../../../../examples/flow-patterns/", import.meta.url),
);
const DESK = ["--application", "src/desk.application.ts"];

const output = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-build-"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "main.js"), "export const main = 1;\n");
  return dir;
};

describe("agboss build", () => {
  it("writes the manifest: unattested, with source digests, files and the profile's models and prompts", async () => {
    const dir = output();
    const call = await agboss(
      ["build", "--no-command", "--out", dir, "--json", ...DESK],
      FLOW_PATTERNS,
      {
        SECRET_TOKEN: "do-not-print-me",
      },
    );
    expect(call.stderr).toMatch(/^manifest [0-9a-f]{64} \(1 files, dev\) — unattested/);
    expect(call.code).toBe(0);
    const { result } = envelope(call) as { result: { manifestHash: string; attested: boolean } };
    expect(result).toMatchObject({ attested: false, files: 1 });
    const text = readFileSync(join(dir, "agboss.manifest.json"), "utf8");
    const manifest = JSON.parse(text) as {
      formatVersion: number;
      files: Record<string, string>;
      sourceDigests: Record<string, string>;
      policyAttestedProfiles: string[];
      packageProvenance: unknown;
      attestation?: unknown;
      profiles: Record<
        string,
        { workflows: Record<string, string>; prompts: object; models: object }
      >;
    };
    expect(manifest).toMatchObject({
      formatVersion: 1,
      policyAttestedProfiles: [],
      packageProvenance: null,
    });
    expect(Object.keys(manifest.files)).toEqual(["dist/main.js"]);
    expect(manifest.attestation).toBeUndefined();
    expect(Object.keys(manifest.sourceDigests).length).toBeGreaterThan(5);
    expect(Object.keys(manifest.profiles)).toEqual(["dev"]);
    expect(Object.keys(manifest.profiles.dev?.workflows ?? {})).toContain("desk-workflow");
    expect(Object.keys(manifest.profiles.dev?.prompts ?? {}).length).toBeGreaterThan(0);
    expect(text).not.toContain("do-not-print-me");
  });

  it("the same project builds the same manifest hash", async () => {
    const first = await agboss(
      ["build", "--no-command", "--out", output(), "--json", ...DESK],
      FLOW_PATTERNS,
    );
    const second = await agboss(
      ["build", "--no-command", "--out", output(), "--json", ...DESK],
      FLOW_PATTERNS,
    );
    expect((envelope(first) as { result: { manifestHash: string } }).result.manifestHash).toBe(
      (envelope(second) as { result: { manifestHash: string } }).result.manifestHash,
    );
  });

  it("without an output directory it is a usage error", async () => {
    const call = await agboss(["build", "--no-command", ...DESK], FLOW_PATTERNS);
    expect(call.code).toBe(2);
    expect(call.stderr).toContain("outputDirectory");
  });
});

describe("policyAttestedProfiles of a build (#1461 decision 106)", () => {
  const policy = (gates: Record<string, { attest?: string[] }>) => ({ gates }) as never;

  it("is the sorted union of every trigger's attest list, canonical, whichever trigger runs the build", () => {
    expect(
      attestedProfilesOf(
        policy({
          protected: { attest: ["staging"] },
          release: { attest: ["prod+economy", "production"] },
          schedule: {},
        }),
      ),
    ).toEqual(["prod,economy", "production", "staging"]);
  });

  it("holds one profile once, and none for a policy that attests nothing or no policy", () => {
    expect(
      attestedProfilesOf(
        policy({ protected: { attest: ["staging"] }, release: { attest: ["staging"] } }),
      ),
    ).toEqual(["staging"]);
    expect(attestedProfilesOf(policy({ protected: {} }))).toEqual([]);
    expect(attestedProfilesOf(undefined)).toEqual([]);
  });

  it("refuses a name that is no profile name, instead of sealing it", () => {
    expect(() => attestedProfilesOf(policy({ release: { attest: ["Prod!"] } }))).toThrow(
      /lowercase letters, digits and dashes/,
    );
  });
});
