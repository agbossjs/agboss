import { storedFieldMask } from "./final-output-mask.js";
import type { PiiRuntime } from "./runtime.js";
import { hiddenByName, recordNamesOf, type RecordNamesDeps } from "./sensitive-names.js";

/**
 * What hides the `sensitive` fields of `deps`' workflow in its spans' texts (#1763): a span leaves the process, so what it
 * shows of a step's state, of a call's request and of an answer goes through the one walk by names a history record does
 * (`hiddenByName`), which reads a JSON text as data. `undefined` when the workflow declares no such field.
 */
export function spanFieldsOf(
  deps: RecordNamesDeps & { readonly pii?: PiiRuntime | undefined },
): ((text: string) => string) | undefined {
  const names = recordNamesOf(deps);
  if (names.size === 0) return undefined;
  const mask = storedFieldMask(deps.pii);
  return (text) => String(hiddenByName(names, text, mask));
}
