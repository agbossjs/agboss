import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError, type CliAdvice, type CliErrorKind } from "../cli/errors.js";
import { moduleEntryOf } from "./child-entry.js";
import { permissionsOf, sealedEnvOf } from "./proof-process.js";
import type { Proved, ProofRequest } from "./prove.js";
import { endOf, rethrowStop, runChild, type ChildCall, type ChildEnd } from "./run-child.js";

/**
 * The proofs of `prove.ts` in a process of their own (#1625), one that nothing leads out of (`proof-process.ts`,
 * `seal.ts`): the actions' own code runs in it. `agboss mcp-cli` answers many calls in one process, where a module once
 * loaded stays what it was — a proof made there after an edit would be of the code before it. The process also ends at
 * `--timeout` whatever the project's code does, and keeps what that code prints off the envelope's stdout.
 */

/** What the child writes in its answer's file. */
export type ProofAnswer =
  | { readonly proved: Proved }
  | {
      readonly refused: {
        readonly kind: CliErrorKind;
        readonly code: string;
        readonly message: string;
        readonly advice: CliAdvice;
      };
    };

/** The child's entry: the compiled one beside this module, else (run from source) the source one under tsx. */
export const childEntryOf = (exists?: (file: string) => boolean): readonly string[] =>
  moduleEntryOf(new URL("./prove-child.js", import.meta.url), exists);

/** Makes the proofs; `undefined` when they did not end in time. */
export async function runProofs(
  request: ProofRequest,
  call: Omit<ChildCall, "argv">,
  entry: readonly string[] = childEntryOf(),
): Promise<Proved | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "agboss-prove-"));
  let end: ChildEnd | undefined;
  try {
    const file = join(dir, "answer.json");
    end = await runChild({
      ...call,
      env: sealedEnvOf(call.env, dir),
      argv: [...permissionsOf(dir), ...entry, JSON.stringify(request), file],
    });
    if (end.timedOut) return undefined;
    if (!existsSync(file))
      throw new CliError(
        "gate",
        "tests.failed",
        `the proofs' process ${endOf(end)} and gave no answer`,
        { hint: "its output is on stderr" },
      );
    const answer = JSON.parse(readFileSync(file, "utf8")) as ProofAnswer;
    if ("proved" in answer) return answer.proved;
    const { kind, code, message, advice } = answer.refused;
    throw new CliError(kind, code, message, advice);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (end !== undefined) rethrowStop(end);
  }
}
