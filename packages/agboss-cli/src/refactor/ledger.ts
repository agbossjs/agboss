import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "../cli/errors.js";

/**
 * Signed item ids in `eval/approvals.jsonl` (#1625): parsed line by line so prefix collisions cannot happen, and
 * failing closed before any write if any non-empty line is not a valid JSON object.
 */
export function ledgerItemsOf(root: string): ReadonlySet<string> {
  const file = join(root, "eval/approvals.jsonl");
  if (!existsSync(file)) return new Set();
  const items = new Set<string>();
  const lines = readFileSync(file, "utf8").split("\n");
  for (let index = 0; index < lines.length; index++) {
    const trimmed = (
      lines[index] ??
      // Stryker disable next-line StringLiteral: extra out-of-bounds iteration trims empty string and skips
      ""
    ).trim();
    if (trimmed === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new CliError(
        "usage",
        "refactor.ledger-invalid",
        `eval/approvals.jsonl line ${String(index + 1)} is not valid JSON: nothing was written`,
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new CliError(
        "usage",
        "refactor.ledger-invalid",
        `eval/approvals.jsonl line ${String(index + 1)} is not a JSON object: nothing was written`,
      );
    const item: unknown = Reflect.get(parsed, "item");
    if (typeof item === "string") items.add(item);
  }
  return items;
}
