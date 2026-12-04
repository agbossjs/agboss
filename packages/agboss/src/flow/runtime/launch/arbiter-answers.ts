import { ComponentKind } from "../records.js";
import { WorkflowFinishTextDto } from "../../../dto/standard/framework.js";
import type { Class } from "../../../components/injection.js";
import { declarationOf } from "../../decorators/declaration.js";
import { Metadata } from "../../metadata.js";

/** The answer as the method reads it: tracked as given by its target (`Metadata.createdBy`, #1274). */
export function trackedAnswer(answer: unknown, target: Class): unknown {
  if (typeof answer !== "object" || answer === null) return answer;
  if (Metadata.has(answer)) return answer;
  return Metadata.with(isTextAgent(target) ? asTextDto(answer) : answer, { createdBy: target });
}

/** A text agent (an `@Agent` without `output`) answers with its reply: a `WorkflowFinishTextDto` (#1283b). */
const isTextAgent = (target: Class): boolean => {
  const declaration = declarationOf(target);
  return declaration?.kind === ComponentKind.Agent && declaration.options.output === undefined;
};

/** The reply `{ text }` as the class the method's parameter names, so `answer instanceof WorkflowFinishTextDto` holds. */
function asTextDto(answer: object): object {
  return answer instanceof WorkflowFinishTextDto
    ? answer
    : Object.assign(Object.create(WorkflowFinishTextDto.prototype) as object, answer);
}
