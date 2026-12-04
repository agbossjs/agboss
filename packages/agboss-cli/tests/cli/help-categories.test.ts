/** #1494 AC1: `agboss help` by group, `help <domain>` by verb group, `help <command>` with everything, `help --json` offline. */
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../../src/cli/commands.js";
import { helpFor, usage } from "../../src/cli/usage.js";
import { agboss, envelope } from "./agboss.js";

interface Described {
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly layer?: string;
  readonly cost?: string;
  readonly network?: string;
  readonly mutates?: string;
  readonly interactive?: string;
  readonly humanOnly?: boolean;
  readonly examples?: readonly { command: string }[];
  readonly exitCodes?: readonly { code: number; meaning: string }[];
  readonly options: readonly { flag: string; repeatable: boolean; choices?: readonly string[] }[];
  readonly subcommands?: readonly Described[];
}

describe("agboss help is grouped", () => {
  it("lists the commands under the five groups, in order, every command once", () => {
    const text = usage();
    const at = [
      "Scaffolding",
      "Language & Verification",
      "Testing & Eval",
      "Trust & Governance",
      "Runtime & Operations",
    ].map((group) => text.indexOf(`\n${group}\n`));

    expect(at.every((index) => index > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const name of Object.keys(COMMANDS))
      expect(text, name).toMatch(new RegExp(`\\n  ${name}\\s`, "u"));
  });

  it("help <domain> lists the verbs of eval by group", () => {
    const text = helpFor("eval") ?? "";

    for (const group of [
      "Inspect & Plan",
      "Run & Compare",
      "Bootstrap & Review",
      "Judges & Calibration",
      "Production Flywheel",
    ])
      expect(text, group).toContain(`\n${group}\n`);
    expect(text).toMatch(/\n {2}approve\s+sign what waits/u);
  });

  it("help <command> says layer, cost, network, mutation, mode, examples and exit codes", () => {
    const text = helpFor("gate run") ?? "";

    expect(text).toContain(
      "Layer: project-gate · Cost: llm · Network: optional · Mutates: read-only · Mode: headless",
    );
    expect(text).toContain("\nExamples:\n  agboss gate run pull-request --json");
    expect(text).toContain("\nExit codes:\n  0  ok");
    expect(text).toContain("7  project gate");
    expect(helpFor("eval approve")).toContain("human-only (a hardware-key touch)");
    expect(helpFor("check")).toContain("--against <path>");
    expect(helpFor("check")).toContain("(repeatable)");
    expect(helpFor("eval run")).toContain("(one of core, full)");
  });
});

describe("agboss help --json is the whole schema, offline", () => {
  it("result is { versions, commands }: every command with every field", async () => {
    const call = await agboss(["help", "--json"]);
    const { result } = envelope(call) as unknown as {
      result: { versions: unknown; commands: Described[] };
    };

    expect(result.versions).toBeDefined();
    expect(result.commands.map((one) => one.name)).toEqual(Object.keys(COMMANDS));
    const check = result.commands.find((one) => one.name === "check");
    expect(check).toMatchObject({
      category: "Language & Verification",
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "headless",
      humanOnly: false,
    });
    expect(check?.options.find((one) => one.flag === "--against")).toMatchObject({
      repeatable: true,
    });
    expect(check?.exitCodes?.map((one) => one.code)).toEqual([0, 2, 3, 6]);
  });

  it("agboss help eval approve --json: one leaf, humanOnly", async () => {
    const call = await agboss(["help", "eval", "approve", "--json"]);

    expect(envelope(call).result).toMatchObject({
      name: "eval approve",
      humanOnly: true,
      interactive: "tty-optional",
    });
  });

  it("help eval --json carries each verb with its group", async () => {
    const call = await agboss(["help", "eval", "--json"]);
    const { result } = envelope(call) as unknown as { result: Described };

    expect(result.subcommands?.find((one) => one.name === "eval plan")?.category).toBe(
      "Inspect & Plan",
    );
  });
});
