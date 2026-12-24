/** #1625 AC6 (review of #1830, M2) — every variable the CLI or the core reads by its name reaches a tool call, or is held back for a reason. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { COMMANDS } from "../../src/cli/commands.js";
import { environmentOf } from "../../src/mcp-cli/call-env.js";
import { toolEntriesOf } from "../../src/mcp-cli/tool-schemas.js";
import { freshRoot, removeRoots } from "../day2-project.js";

/** Read by its name and not passed on, unless the project names it: why. */
const HELD_BACK: Readonly<Record<string, string>> = {
  BROWSER: "agboss studio opens one; it is no tool",
  GIT_OPTIONAL_LOCKS: "set by the CLI for the git it runs, not read",
  GIT_TERMINAL_PROMPT: "set by the CLI for the git it runs, not read",
  LANGCHAIN_ENDPOINT: "agboss studio reads it; it is no tool",
  LANGSMITH_ENDPOINT: "agboss studio reads it; it is no tool",
  NODE_OPTIONS: "it would load code into every call; the eval commands read it to clear it",
  NODE_PATH: "it would change which code a call loads; the eval commands read it to clear it",
  RUST_BACKTRACE:
    "it only says how much of a stack is printed, and AGBOSS_BACKTRACE, which is passed, comes first",
  TOKEN: "an example in a comment",
};

// a name with a capital first is a type (`ApplicationEnv["envOf"]`), which reads nothing
const READS =
  /\b(?![A-Z])(?:\w*[eE]nv)(?:\([^()]*\))?\??\.([A-Z][A-Z0-9_]+|npm_config_\w+)\b|\b(?![A-Z])(?:\w*[eE]nv)(?:\([^()]*\))?\??\.?\["(\w+)"\]/gu;

const sources = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.includes("scaffold"))
    .map((file) => readFileSync(join(folder, file), "utf8"));

it("every variable read by its name is passed to a call, or held back with a reason", () => {
  const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
  const read = new Set(
    [...sources(at("../../src")), ...sources(at("../../../agboss/src"))].flatMap((text) =>
      [...text.matchAll(READS)].map((match) => match[1] ?? match[2] ?? ""),
    ),
  );
  const root = freshRoot("variables");
  const entry = toolEntriesOf(COMMANDS).find((one) => one.tool.name === "agboss_gate_run");
  if (entry === undefined) throw new Error("no tool agboss_gate_run");
  const given = Object.fromEntries([...read].map((name) => [name, "x"]));

  const { withheld } = environmentOf(given, entry, root);
  removeRoots();

  expect(read.size).toBeGreaterThan(30);
  expect([...withheld].sort()).toEqual(Object.keys(HELD_BACK).sort());
});
