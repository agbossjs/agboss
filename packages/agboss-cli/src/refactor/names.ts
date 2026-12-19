import { CliError } from "../cli/errors.js";
import { kebabOf } from "../targets/component-targets.js";

/** The names of a rename (#1625): a kebab-case name that ends with the kind of the component, and the class it makes. */

const KEBAB = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

/** `intake-agent` → `IntakeAgent`. */
export const pascalOf = (name: string): string =>
  name
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");

/** The suffix a component's name carries: `-agent` for an `@Agent`, `-workflow-start` for a `@WorkflowStart`. */
export const suffixOf = (decorator: string): string => `-${kebabOf(decorator)}`;

/** The new name, or `refactor.invalid-name` (exit 2) saying which rule it breaks. */
export function validNewName(name: string, decorator: string): string {
  const suffix = suffixOf(decorator);
  if (!KEBAB.test(name))
    throw new CliError("usage", "refactor.invalid-name", `${name} is not a kebab-case name`, {
      hint: `name it <words>${suffix}`,
    });
  if (!name.endsWith(suffix) || name === suffix.slice(1))
    throw new CliError(
      "usage",
      "refactor.invalid-name",
      `${name} does not end with the kind of the component (${suffix.slice(1)})`,
      { hint: `name it <words>${suffix}` },
    );
  return name;
}

/** The part of a name before its kind: `refund-tool` → `refund`. */
export const stemOf = (name: string, decorator: string): string =>
  name.slice(0, name.length - suffixOf(decorator).length);
