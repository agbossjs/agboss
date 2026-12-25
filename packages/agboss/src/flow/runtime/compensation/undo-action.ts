import type { Class } from "../../../components/injection.js";
import type { ResolvedField } from "../../analyse/fields.js";
import { undoOf } from "../../analyse/compensation.js";
import { slotOfField } from "../../analyse/scope.js";
import type { CompensationEntry } from "../../compensation.js";
import type { ActionDeclaration } from "../../decorators/declaration.js";
import type { RuntimeGraph } from "../graph-model.js";

/** What an undo action is: `execute(input)`. */
interface ExecutableAction {
  execute(input: Readonly<Record<string, unknown>>): Promise<unknown>;
}

/** Whether `value` is an instantiated action with `execute`. */
export const isExecutable = (value: unknown): value is ExecutableAction =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "execute") === "function";

/** The undo action's fields, resolved like a node's (it need not be a node of the graph). */
export const undoFieldsOf = (undo: ActionDeclaration): readonly ResolvedField[] =>
  Object.entries(undo.options.input ?? {}).map(([name, shape]) => ({
    name,
    // Stryker disable next-line StringLiteral: `readInput` reads a field by its name and slot; the label only names it in an assembly error
    label: `${undo.options.name}.${name}`,
    shape,
    ...slotOfField(shape),
    // Stryker disable next-line BooleanLiteral: `readInput` never reads `isPassThrough` (the assembly's checks do)
    isPassThrough: false,
  }));

/** The undo action's class and declaration, named by the compensated action's own. */
export function undoActionOf(
  graph: RuntimeGraph,
  entry: CompensationEntry,
): [Class, ActionDeclaration] {
  const found = undoOf(graph.nodes.get(entry.action)?.component);
  if (found === undefined)
    throw new TypeError(`${entry.action} has no compensateWith action to undo it`);
  return [found.undo, found.compensator];
}
