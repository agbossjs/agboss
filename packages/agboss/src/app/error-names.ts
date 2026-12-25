import { errorCausesOf, safeErrorProperty } from "../core/error-causes.js";

/**
 * An error as a log may name it (#946): the class names along its cause chain — never a message,
 * which a channel or a store may fill with an id that is a capability.
 */
export function errorNamesOf(error: unknown): string {
  const names: string[] = [];
  for (const current of errorCausesOf(error, { limit: 5, includeNonErrors: true })) {
    if (!(current instanceof Error)) {
      names.push(typeof current);
      break;
    }
    const name = safeErrorProperty(current, "name");
    names.push(typeof name === "string" ? name : "Error");
  }
  return names.join(" < ");
}
