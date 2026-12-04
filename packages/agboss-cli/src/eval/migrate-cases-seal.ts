import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandContext } from "../cli/context.js";
import { trustPathsOf } from "./trust-store.js";

/** The files that must be what they were when a migration ends (#1031): the ledger, the registry and the policy. */
export type Sealed = ReadonlyMap<string, string | undefined>;

const textOf = (file: string): string | undefined =>
  existsSync(file) ? readFileSync(file, "utf8") : undefined;

/** The sealed files and their text now. */
export function seal(context: CommandContext, root: string): Sealed {
  const paths = trustPathsOf(context, root);
  const files = [paths.ledger, paths.signers, join(root, "gates.yaml"), join(root, "gates.yml")];
  return new Map(files.map((file) => [file, textOf(file)]));
}

/** Puts the sealed files back as they were; whether any of them had been touched. */
export function restoreSealed(sealed: Sealed): boolean {
  let touched = false;
  for (const [file, text] of sealed) {
    if (textOf(file) === text) continue;
    touched = true;
    if (text === undefined) rmSync(file, { force: true });
    else writeFileSync(file, text);
  }
  return touched;
}
