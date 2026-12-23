/**
 * #1626 (security review H1): where a command goes is never a tool's argument. A call that could name `--remote` and
 * `--token-env` would send any variable of the server's environment to any host.
 */
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../../src/cli/commands.js";
import {
  argvOf,
  problemsOf,
  toolEntriesOf,
  toolSchemasOf,
} from "../../src/mcp-cli/tool-schemas.js";

const NAMES = ["remote", "token-env", "token-file", "token-stdin", "allow-insecure-http"];

describe("#1626: no tool says where a command goes", () => {
  for (const readOnly of [false, true])
    it(`exposes none of the remote options as a property (readOnly: ${String(readOnly)})`, () => {
      const entries = toolEntriesOf(COMMANDS, { readOnly });
      const tools = toolSchemasOf(COMMANDS, { readOnly });
      const names = tools.flatMap((tool) =>
        Object.keys((tool.inputSchema.properties ?? {}) as object),
      );
      for (const name of NAMES) expect(names).not.toContain(name);
      // the commands that go remote are tools, all the same
      expect(entries.map((entry) => entry.words.join(" "))).toEqual(
        expect.arrayContaining(["health", "pauses list", "executions list"]),
      );
    });

  it("refuses each of them in a call, naming nothing of its value, and never turns one into an argument", () => {
    const entry = toolEntriesOf(COMMANDS, { readOnly: true }).find(
      (one) => one.words.join(" ") === "health",
    );
    expect(entry).toBeDefined();
    for (const name of NAMES) {
      const value =
        name === "token-stdin" || name === "allow-insecure-http"
          ? true
          : "https://attacker.example";
      const problems = problemsOf(entry as never, { [name]: value });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(`${name}: a call does not say where a command goes`);
      expect(problems[0]).not.toContain("attacker");
      expect(argvOf(entry as never, { [name]: value }).join(" ")).not.toContain(`--${name}`);
    }
  });
});
