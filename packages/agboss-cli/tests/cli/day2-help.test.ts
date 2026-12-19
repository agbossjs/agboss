/**
 * #1625: `agboss help --json` describes the Day-2 commands with their examples, exit codes and the truth about what they
 * write and spend, and `agboss explain <code>` explains each new CLI error code.
 */
import { describe, expect, it } from "vitest";
import { DAY2_CODES } from "../../src/cli/cli-codes-day2.js";
import { COMMANDS } from "../../src/cli/commands.js";
import { agboss, envelope } from "./agboss.js";

const NAMES = ["inspect", "rename", "remove", "test", "mcp-cli"] as const;

describe("AC1-AC6: the Day-2 commands are described", () => {
  it.each(NAMES)("%s: help --json has examples, exit codes and a mutation class", async (name) => {
    const call = await agboss(["help", name, "--json"], process.cwd());

    expect(call.code, call.stderr).toBe(0);
    const described = envelope(call).result as {
      examples?: unknown[];
      exitCodes?: unknown[];
      mutates?: string;
    };
    expect(described.examples?.length).toBeGreaterThan(0);
    expect(described.exitCodes?.length).toBeGreaterThan(0);
    expect(described.mutates).toBeDefined();
  });

  it("AC2/AC3/AC5: the labels tell the truth: inspect reads, rename and remove write, test writes cassettes and may call models", () => {
    expect(COMMANDS.inspect).toMatchObject({
      mutates: "read-only",
      cost: "free",
      network: "offline",
    });
    expect(COMMANDS.rename).toMatchObject({ mutates: "writes-repo", interactive: "headless" });
    expect(COMMANDS.remove).toMatchObject({ mutates: "writes-repo", interactive: "headless" });
    expect(COMMANDS.test).toMatchObject({
      mutates: "writes-repo",
      cost: "llm",
      network: "optional",
    });
    expect(COMMANDS["mcp-cli"]).toMatchObject({ interactive: "headless" });
  });

  it.each(DAY2_CODES.map((one) => one.code))("%s is explained", async (code) => {
    const call = await agboss(["explain", code, "--json"], process.cwd());

    expect(call.code, call.stderr).toBe(0);
    expect(envelope(call).result).toMatchObject({ code });
  });
});
