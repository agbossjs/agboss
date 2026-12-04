import { describe, expect, it } from "vitest";
import { COMMANDS, helpFor, usage } from "../../src/cli/usage.js";

describe("agboss help (#104)", () => {
  it("AC1: lists every operation with a one-line description", () => {
    const text = usage();

    for (const [name, command] of Object.entries(COMMANDS))
      expect(text).toContain(`${name.padEnd(11)} ${command.summary}`);
    expect(text).toContain("(short: agb)");
  });

  it("AC2: one command's usage and all its options; unknown → undefined", () => {
    const run = helpFor("run") ?? "";

    expect(run).toContain(`agboss run — ${COMMANDS.run?.summary ?? ""}`);
    expect(run).toContain(`Usage: ${COMMANDS.run?.usage ?? ""}`);
    expect(run).toMatch(/--start <name>\s+the workflow start/);
    // the retired commands are no commands (#863): golden, replay and compare leave no help behind
    for (const gone of ["compare", "golden", "replay"]) expect(helpFor(gone)).toBeUndefined();
    expect(helpFor("help")).toContain("Usage: agboss help [<command> [<subcommand>]] [--json]");
    expect(helpFor("nope")).toBeUndefined();
  });

  it("AC3: every command in the list has its own help, from the same description", () => {
    for (const name of Object.keys(COMMANDS))
      expect(helpFor(name)).toContain(`agboss ${name} — ${COMMANDS[name]?.summary ?? ""}`);
  });
});
