import type { ApplicationOptions } from "../application/application.js";
import type { Class } from "../components/injection.js";
import { flowClassesOf, withChildWorkflows } from "../flow/analyse/child-workflow.js";
import { executionFieldsOf, tenantFieldsOf } from "../flow/context/context-values.js";
import { ExecutionContext } from "../flow/context/execution-context.js";
import { TenantContext } from "../flow/context/tenant-context.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import type { WorkflowStartInput } from "../flow/decorators/workflow-start.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { validInputOf } from "../flow/runtime/start-input.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { ScheduleTickDto } from "./schedule-tick.dto.js";
import { buildsInput, type ScheduleMeta } from "./schedule.decorator.js";

/** What a schedule starts and with what (#1615): the rules of its `start`, `input`, `buildInput` and `tenant`. */

/** The starts of the application's workflows, the children they launch included, each with its workflow's name. */
export function startsOf(
  options: Pick<ApplicationOptions, "workflows">,
): ReadonlyMap<Class, string> {
  const starts = new Map<Class, string>();
  for (const workflow of withChildWorkflows(options.workflows)) {
    const declared = declarationOf(workflow);
    if (declared?.kind !== ComponentKind.Workflow) continue;
    for (const node of flowClassesOf(declared.options.flow))
      if (declarationOf(node)?.kind === ComponentKind.WorkflowStart)
        starts.set(node, declared.options.name);
  }
  return starts;
}

/** Why a value is refused: the fields and the rules they break, never the value. */
function refusalOf(check: () => unknown): string | undefined {
  try {
    check();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "it was refused";
  }
}

/** Whether a slot can start it with no input of the schedule's own: it takes the tick, or requires nothing. */
const takesNothing = (input: WorkflowStartInput, start: string): boolean =>
  input === ScheduleTickDto || refusalOf(() => validInputOf(input, start, {})) === undefined;

function inputProblems(
  input: WorkflowStartInput,
  start: string,
  cls: Class,
  meta: ScheduleMeta,
): RuleViolation[] {
  const { name } = meta;
  if (meta.input === undefined) {
    if (buildsInput(cls) || takesNothing(input, start)) return [];
    const message = `${name}: ${start} requires an input — give the schedule input, a buildInput(tick) method, or let the start take ScheduleTickDto`;
    return [violation("schedule.input-missing", message, [name])];
  }
  if (buildsInput(cls))
    return [
      violation("schedule.input-conflict", `${name} has both input and buildInput() — keep one`, [
        name,
      ]),
    ];
  const refusal = refusalOf(() => validInputOf(input, start, meta.input));
  return refusal === undefined
    ? []
    : [violation("schedule.input-invalid", `${name}: ${refusal}`, [name])];
}

/** The contexts of its runs: the tenant it names, and an execution context that asks for nothing it cannot give. */
function contextProblems(options: ApplicationOptions, meta: ScheduleMeta): RuleViolation[] {
  const { name, tenant } = meta;
  const { tenantContext = TenantContext, executionContext = ExecutionContext } = options;
  const found: RuleViolation[] = [];
  if (tenant === undefined && options.tenantContext !== undefined)
    found.push(
      violation(
        "schedule.input-missing",
        `${name} names no tenant — ${options.name} declares ${tenantContext.name}, so every run says whose it is: tenant: { … }`,
        [name],
      ),
    );
  else {
    const refusal = refusalOf(() => tenantFieldsOf(tenantContext, tenant));
    if (refusal !== undefined)
      found.push(violation("schedule.input-invalid", `${name}: its tenant: ${refusal}`, [name]));
  }
  if (refusalOf(() => executionFieldsOf(executionContext, undefined)) !== undefined)
    found.push(
      violation(
        "schedule.input-missing",
        `${name}: ${executionContext.name} requires values only a caller has, and a schedule has no caller — make them optional`,
        [name],
      ),
    );
  return found;
}

/** `[schedule.start-unlisted]`, `[schedule.input-*]`: what a schedule starts, with what and for whom. */
export function inputViolations(
  options: ApplicationOptions,
  starts: ReadonlyMap<Class, string>,
  cls: Class,
  meta: ScheduleMeta,
): RuleViolation[] {
  const declared = declarationOf(meta.start);
  if (declared?.kind !== ComponentKind.WorkflowStart || !starts.has(meta.start))
    return [
      violation(
        "schedule.start-unlisted",
        `${meta.name}: ${meta.start.name || "its start"} is no start of ${options.name}'s workflows — list its workflow in @Application({ workflows })`,
        [meta.name],
      ),
    ];
  return [
    ...inputProblems(declared.options.input, declared.options.name, cls, meta),
    ...contextProblems(options, meta),
  ];
}
