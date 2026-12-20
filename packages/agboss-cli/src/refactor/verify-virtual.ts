import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliIo } from "../cli/context.js";
import { field } from "../mcp-cli/record.js";
import { CliError } from "../cli/errors.js";
import { runCli } from "../cli/run-cli.js";
import type { VirtualWorkspace } from "./virtual-workspace.js";

/**
 * The compiler's word on the project as it would be (#1625): the workspace is written into a throw-away copy of the
 * project (under `<root>/.agboss/`, so the project's dependencies resolve as they do for the project) and `agboss
 * check` runs there, in this process. A project that fails it is `refactor.breaks-graph` (exit 3) with the
 * problems; the real tree is not touched either way, and the copy is removed.
 */

const SKIPPED: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".agboss",
  "dist",
  "coverage",
  ".stryker-tmp",
  ".scaffold-tmp",
]);

function problemsOf(stdout: string, stderr: string): readonly string[] {
  const parsed = parseJson(stdout);
  const [envelope] = parsed;
  const error = field(envelope, "error");
  const found = [
    field(field(envelope, "result"), "problems"),
    field(field(error, "details"), "problems"),
  ].find((one) => Array.isArray(one) && one.length > 0);
  const message = field(error, "message");
  if (Array.isArray(found)) return found.map((one) => JSON.stringify(one));
  if (typeof message === "string") return [message];
  // an envelope that says nothing more is the problem as it is; output that is no envelope is its lines
  if (parsed.length > 0) return [JSON.stringify(envelope)];
  return `${stdout}\n${stderr}`.split("\n").filter((line) => line.trim() !== "");
}

/** The JSON a text says, as the one value of a list; the empty list for a text that is none. */
function parseJson(text: string): readonly unknown[] {
  try {
    return [JSON.parse(text)];
  } catch {
    return [];
  }
}

/** Checks the workspace's project; throws `refactor.breaks-graph` with the problems when it fails. */
export async function verifyVirtualProject(
  workspace: VirtualWorkspace,
  io: CliIo,
  run: typeof runCli = runCli,
): Promise<void> {
  const { root } = workspace;
  const made = !existsSync(join(root, ".agboss"));
  const stage = join(root, ".agboss", `refactor-${String(process.pid)}-${String(Date.now())}`);
  // a copy that cannot be made leaves nothing to remove, and its error is the one that is thrown
  mkdirSync(stage, { recursive: true });
  try {
    for (const name of readdirSync(root))
      if (!SKIPPED.has(name)) cpSync(join(root, name), join(stage, name), { recursive: true });
    for (const [path, text] of workspace.entries()) {
      if (text === null) rmSync(join(stage, path), { force: true });
      else {
        mkdirSync(dirname(join(stage, path)), { recursive: true });
        writeFileSync(join(stage, path), text);
      }
    }
    let stdout = "";
    let stderr = "";
    const code = await run(["check", "--json", "--quiet"], {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => (stderr += text) },
      env: { ...io.env },
      trustedEnv: { ...(io.trustedEnv ?? io.env) },
      cwd: stage,
      stdinIsTTY: false,
      ...(io.registerTypeScript === undefined ? {} : { registerTypeScript: io.registerTypeScript }),
    });
    if (code !== 0)
      throw new CliError(
        "language",
        "refactor.breaks-graph",
        "the project after the change does not pass agboss check; nothing was written",
        {
          hint: "keep the component, or remove what reads it first",
          details: { problems: problemsOf(stdout, stderr) },
        },
      );
  } finally {
    // force: a stage already gone must not mask the error the try threw
    rmSync(made ? join(root, ".agboss") : stage, { recursive: true, force: true });
  }
}
