import { droppedKeysOf } from "../dto/dropped-keys.js";
import { pathOf } from "../dto/errors.js";

/**
 * Why a recorded answer does not fit the form of the running build (#1614): `validate` — the pause's own validator in this build —
 * refuses it, or drops a part of it, at any depth. In a rolling deployment another build may have accepted the answer: a build that
 * went on without a field it does not know would act on half an answer. `undefined` when the answer fits.
 */
export function misfitOf(
  decision: unknown,
  validate: (decision: unknown) => unknown,
): string | undefined {
  try {
    const dropped = droppedKeysOf(decision, validate(decision));
    if (dropped.length === 0) return undefined;
    return `${dropped.map((path) => pathOf(path)).join(", ")}: no field of this build's form`;
  } catch (error) {
    // the validator's own message names the fields and never a value
    return error instanceof Error ? error.message : String(error);
  }
}
