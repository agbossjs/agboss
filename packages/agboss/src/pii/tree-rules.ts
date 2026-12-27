import type { FieldMask } from "../dto/redact.js";
import { storedFieldMask } from "./final-output-mask.js";
import { hiddenOr, NOT_HIDDEN } from "./hidden-on-failure.js";
import type { HideOwn } from "./known-records.js";
import { knownValuesOf, type HideKnown } from "./known-values.js";
import type { PiiRuntime } from "./runtime.js";
import {
  hiddenByName,
  recordNameDtosOf,
  sensitiveNamesOf,
  type RecordNamesDeps,
  type SensitiveNames,
} from "./sensitive-names.js";

/**
 * What hides the `sensitive` fields of a workflow's tree — its own and its children's, at any depth — in what is told of its
 * steps outside its records: a span, a log entry (#1763). A parent's step ends with its child's error and shows its child's
 * values; a workflow of the same application outside the tree has no say in it.
 */
export interface TreeRules {
  /** A value with every field named like a `sensitive` one hidden; a JSON text is read as data. */
  readonly named: HideOwn;
  /** What hides the values `held` has under the sensitive names, wherever a text quotes one. */
  readonly known: (held: unknown) => HideOwn;
}

/** One workflow of a tree: what declares its sensitive fields, and its policies. */
export type RuledWorkflow = RecordNamesDeps & { readonly pii?: PiiRuntime | undefined };

/** The rules of the tree whose workflows `tree` gives, its root first: read once, at the first use, when all are built. */
export function treeRulesOf(tree: () => readonly RuledWorkflow[]): TreeRules {
  let kept: { readonly names: SensitiveNames; readonly mask: FieldMask } | undefined;
  const read = () => {
    if (kept !== undefined) return kept;
    const workflows = tree();
    const names = sensitiveNamesOf(new Set(workflows.flatMap(recordNameDtosOf)));
    kept = { names, mask: storedFieldMask(workflows[0]?.pii) };
    return kept;
  };
  return {
    named: (value) => {
      const { names, mask } = read();
      return hiddenByName(names, value, mask);
    },
    known: (held) => {
      const { names, mask } = read();
      const notHidden: HideKnown = () => NOT_HIDDEN;
      const hide = hiddenOr<HideKnown>(
        () => knownValuesOf(names, held),
        // Stryker disable next-line ArrowFunction: equivalent — hide is local and called only inside the hiddenOr(..., () => NOT_HIDDEN) below, so returning undefined throws TypeError and still yields NOT_HIDDEN
        () => notHidden,
      );
      return (value) =>
        hiddenOr(
          () => hide(mask, value),
          () => NOT_HIDDEN,
        );
    },
  };
}
