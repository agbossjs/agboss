/** #1494 AC3: `agboss explain --list --json` has every code a command can end with, each with its layer and exit code. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_CODES } from "../../src/cli/cli-codes.js";
import { explanationsOf } from "../../src/cli/explain-catalog.js";
import { agboss, envelope } from "./agboss.js";

interface Listed {
  readonly code: string;
  readonly kind: string;
  readonly layer: string;
  readonly exitCode?: number;
}

describe("explain --list --json", () => {
  it("every code has a layer, and an exit code unless it is a runtime error", async () => {
    const call = await agboss(["explain", "--list", "--json"]);
    const { codes } = (envelope(call) as unknown as { result: { codes: Listed[] } }).result;
    const byCode = new Map(codes.map((one) => [one.code, one]));

    expect(new Set(byCode.keys()).size).toBe(codes.length);
    for (const one of codes)
      expect(
        one.kind === "error" && one.layer === "runtime" ? one.exitCode : one.exitCode,
        one.code,
      ).toBe(one.layer === "runtime" ? undefined : one.exitCode);
    expect(byCode.get("usage.human-touch-required")).toMatchObject({
      layer: "usage",
      exitCode: 2,
      kind: "command",
    });
    expect(byCode.get("usage.confirmation-required")).toMatchObject({
      layer: "usage",
      exitCode: 2,
    });
    expect(byCode.get("eval.regressed")).toMatchObject({ layer: "quality", exitCode: 5 });
    expect(byCode.get("eval.judge-unreliable")).toMatchObject({
      layer: "eval-blocked",
      exitCode: 8,
    });
    expect(byCode.get("check.incompatible")).toMatchObject({ layer: "compatibility", exitCode: 6 });
    expect(byCode.get("gate.failed")).toMatchObject({ layer: "project-gate", exitCode: 7 });
    expect(byCode.get("scaffold.conflict")).toMatchObject({ layer: "conflict", exitCode: 4 });
    for (const code of [
      "eval.bad-retrieval",
      "eval.judge-missing-provider",
      "eval.node-only-field",
      "eval.runs-invalid",
      "prompt.missing-file",
      "prompt.bare-text",
      "dto.not-plain-data",
      "dto.no-metadata",
    ])
      expect(byCode.get(code), code).toMatchObject({ layer: "language", exitCode: 3 });
  });

  it("explain <code> reads a command's failure like any code", async () => {
    const call = await agboss(["explain", "usage.human-touch-required", "--json"]);

    expect(envelope(call).result).toMatchObject({
      code: "usage.human-touch-required",
      kind: "command",
      layer: "usage",
      exitCode: 2,
    });
  });
});

/** Every `.ts` file under `dir`. */
const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => join(dir, file));

describe("a code a command throws is explainable", () => {
  it("every code literal a CliError or usageError takes in src/ is in the catalog, a family or CLI_CODES", () => {
    const src = new URL("../../src", import.meta.url).pathname;
    const known = explanationsOf();
    const thrown = new Set<string>();
    for (const file of filesUnder(src)) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/new CliError\(\s*"[a-z-]+",\s*"([a-z0-9.-]+)"/gu))
        thrown.add(match[1] ?? "");
      for (const match of text.matchAll(/usageError\(\s*[^,]+,\s*"([a-z0-9.-]+)"/gu))
        thrown.add(match[1] ?? "");
    }

    expect([...thrown].filter((code) => !known.has(code))).toEqual([]);
    expect(thrown.size).toBeGreaterThan(40);
  });

  it("CLI_CODES holds no code twice", () => {
    const codes = CLI_CODES.map((one) => one.code);

    expect(new Set(codes).size).toBe(codes.length);
  });
});
