/**
 * #1464, #1467: the lines of gates.yaml the gate reads — what each line takes and refuses at its edges (the shape of a duration, of
 * a spend, of a package name, the least a drift sample is), and the words of a policy that is refused.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { readGatesPolicy } from "../../src/cli/gates-policy.js";

const read = (yaml: string) => {
  const root = mkdtempSync(join(tmpdir(), "agboss-gates-lines-"));
  writeFileSync(join(root, "gates.yaml"), yaml);
  return readGatesPolicy(root);
};
const accepted = (yaml: string): boolean => {
  try {
    read(yaml);
    return true;
  } catch (error) {
    if (error instanceof CliError) return false;
    throw error;
  }
};
const messageOf = (yaml: string): string => {
  try {
    read(yaml);
  } catch (error) {
    if (error instanceof CliError) return error.message;
    throw error;
  }
  return "accepted";
};

const evalLine = (line: string): string => `gates:\n  protected:\n    eval: { ${line} }\n`;

describe("a limit in time", () => {
  it.each(["0", "500ms", "30s", "15m", "24h", "7d", "100d"])("takes %s", (value) => {
    expect(accepted(evalLine(`judgeGateTtl: ${value}`))).toBe(true);
  });

  it.each(["h24", "x24h", "24hx", "24", "1.5h", "24 h", "24w", "-1h", "1"])(
    "refuses %s",
    (value) => {
      expect(accepted(evalLine(`judgeGateTtl: "${value}"`))).toBe(false);
    },
  );
});

describe("a limit in spend", () => {
  it.each(["2 USD", "12 USD", "0.5 USD", "2.50 USD", "10.125 USD"])("takes %s", (value) => {
    expect(accepted(evalLine(`maxSpend: "${value}"`))).toBe(true);
  });

  it.each([
    "x2 USD",
    "2 USDx",
    "2 EUR",
    "2USD",
    ".5 USD",
    "2. USD",
    "2.x USD",
    "2.5.1 USD",
    "-2 USD",
  ])("refuses %s", (value) => {
    expect(accepted(evalLine(`maxSpend: "${value}"`))).toBe(false);
  });
});

describe("the project-wide lines", () => {
  it("takes the drift sample from five, and no fewer", () => {
    expect(accepted(evalLine("driftMinSamples: 4"))).toBe(false);
    expect(accepted(evalLine("driftMinSamples: 5"))).toBe(true);
    expect(accepted(evalLine("driftMinSamples: 50"))).toBe(true);
    expect(accepted(evalLine("driftMinSamples: 5.5"))).toBe(false);
  });

  it.each(["warn", "error"])("takes language warnings: %s, and no other", (value) => {
    expect(read(`language: { warnings: ${value} }`)).toEqual({ language: { warnings: value } });
    expect(accepted("language: { warnings: off }")).toBe(false);
  });

  it.each(["warn", "error", "off"])("takes skills: %s", (value) => {
    expect(read(`skills: ${value}`)).toEqual({ skills: value });
  });

  it.each(["hardware", "ssh-key", "none"])("takes signing mode %s, and no other", (mode) => {
    expect(read(`signing: { mode: ${mode} }`)).toEqual({ signing: { mode } });
    expect(accepted("signing: { mode: pgp }")).toBe(false);
  });

  it("takes the blind-node gate with the project's other eval lines, and no gate-only line", () => {
    expect(read("eval: { noBlindNodes: true, judgeGateTtl: 1h, replayCacheTtl: 0 }")).toEqual({
      eval: { noBlindNodes: true, judgeGateTtl: "1h", replayCacheTtl: 0 },
    });
    expect(accepted("eval: { maxSpend: 1 USD }")).toBe(false);
  });

  it("takes the policy area's paths: each a text of one character at least", () => {
    expect(read("policy: { exclude: [docs/, build], include: [tests/setup.ts] }")).toEqual({
      policy: { exclude: ["docs/", "build"], include: ["tests/setup.ts"] },
    });
    expect(accepted("policy: { exclude: [''] }")).toBe(false);
    expect(accepted("policy: { include: [''] }")).toBe(false);
    expect(accepted("policy: { other: [a] }")).toBe(false);
  });

  it("takes the compatibility snapshots, at least one, none of them empty", () => {
    expect(accepted("compatibility: { against: [a] }")).toBe(true);
    expect(accepted("compatibility: { against: [] }")).toBe(false);
    expect(accepted("compatibility: { against: [''] }")).toBe(false);
  });
});

describe("an @agboss package the gate cannot verify", () => {
  const entry = (name: string, extra = ""): string =>
    `supplyChain:\n  allowUnverifiedPackages:\n    - { packageName: "${name}", reason: r${extra} }\n`;

  it.each(["@agboss/core", "@agboss/a.b_c-d", "@agboss/9lives"])("takes %s", (name) => {
    expect(accepted(entry(name))).toBe(true);
  });

  it.each([
    "x@agboss/core",
    "@agboss/core!",
    "@agboss/",
    "@agboss/-a",
    "@other/core",
    "agboss/core",
    "@agboss/A",
  ])("refuses %s", (name) => {
    expect(accepted(entry(name))).toBe(false);
  });

  it("takes an expiry that is a date and time, and says what it wants of one that is not", () => {
    expect(accepted(entry("@agboss/core", ", expiresAt: 2031-01-01T00:00:00Z"))).toBe(true);
    expect(messageOf(entry("@agboss/core", ", expiresAt: not-a-date"))).toBe(
      "gates.yaml is not a gate policy — supplyChain.allowUnverifiedPackages.0.expiresAt: a date and time",
    );
  });
});

describe("the words of a policy that is refused", () => {
  it("says a file that is no YAML is no YAML", () => {
    expect(messageOf("language: [unclosed")).toBe("gates.yaml is not valid YAML");
  });

  it("says the file, where there is no path to name", () => {
    expect(messageOf("- a")).toMatch(/^gates\.yaml is not a gate policy — the file: .+/u);
  });

  it("names an unknown line in the singular, unknown lines in the plural, each with where it is", () => {
    expect(messageOf("langauge: 1")).toBe(
      "gates.yaml is not a gate policy — the file: unknown line langauge",
    );
    expect(messageOf("a: 1\nb: 2")).toBe(
      "gates.yaml is not a gate policy — the file: unknown lines a, b",
    );
    expect(messageOf("gates:\n  nightly: {}")).toBe(
      "gates.yaml is not a gate policy — gates: unknown line nightly",
    );
  });

  it("names every issue, in the order found, with a semicolon between, and never the value", () => {
    const message = messageOf("skills: hunter2\nlanguage: { warnings: hunter3 }");

    expect(message).toMatch(
      /^gates\.yaml is not a gate policy — language\.warnings: .+; skills: .+$/u,
    );
    expect(message).not.toContain("hunter");
  });

  it("says where the holdout may not be asked for", () => {
    expect(messageOf("gates:\n  protected:\n    eval: { holdout: true }\n")).toBe(
      "gates.yaml is not a gate policy — gates.protected.eval.holdout: the holdout runs only on the release and schedule gates",
    );
  });
});
