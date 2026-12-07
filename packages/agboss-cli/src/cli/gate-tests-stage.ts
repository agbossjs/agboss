import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CommandContext } from "./context.js";
import { CliError } from "./errors.js";
import type { Stop } from "./gate-stop.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/** Whether the policy asks for the tests stage at this trigger. */
export const asksTests = (policy: GatesPolicy, trigger: Trigger): boolean =>
  policy.tests !== undefined || policy.gates?.[trigger]?.tests !== undefined;

/** The project's root: the folder of the nearest `package.json` from the working directory. */
function rootFrom(cwd: string): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return resolve(cwd);
  }
}

/**
 * The tests stage (#997, #1464 decision 26): `tests.command` of the policy, run in the project's
 * root with its output on stderr. It fails closed: a policy that asks for tests and names no command
 * has nothing to run (`gate.tests-command-missing`), and a command that exits non-zero is
 * `tests.command-failed`; both are exit 7. The command is the project's own (`npm test`), never a
 * report committed to the repository.
 */
export function testsStop(context: CommandContext, policy: GatesPolicy): Stop | undefined {
  const command = policy.tests?.command;
  if (command === undefined)
    return {
      failure: new CliError(
        "gate",
        "gate.tests-command-missing",
        "gates.yaml requires tests and names no tests.command to run them",
      ),
      failedStage: "tests",
    };
  context.say(`running the tests: ${command}`);
  const ran = spawnSync(command, {
    shell: true,
    cwd: rootFrom(context.io.cwd),
    stdio: ["ignore", 2, 2],
  });
  if (ran.status === 0) return undefined;
  return {
    failure: new CliError(
      "gate",
      "tests.command-failed",
      `tests.command exited ${String(ran.status)}`,
    ),
    failedStage: "tests",
  };
}
