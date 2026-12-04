import { explainedRuleCodes } from "@agboss/core/internal";
import { CLI_CODES } from "./cli-codes.js";

let codes: ReadonlySet<string> | undefined;

/**
 * Whether `agboss explain <code>` knows a code a command ends with (#1494): the failures of the commands and
 * the rules of the catalog. The error families a running application throws are not read: a command never ends
 * with one (and this stays cheap on every failure).
 */
export function isExplainable(code: string): boolean {
  codes ??= new Set([...CLI_CODES.map((one) => one.code), ...explainedRuleCodes()]);
  return codes.has(code);
}
