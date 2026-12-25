import { dryRunPeer } from "../../app/dry-run-service.js";
import type { DtoClass } from "../../dto/types.js";
import { isHandedOver } from "../../app/handed-over.js";
import { ExecutionLeaseLostError } from "../../app/lease-lost.js";
import { errorRecordOf } from "../../core/error-record.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { currentFrame } from "../../flow/context/frame.js";
import { stepRecordOf } from "../../flow/observers/execution-event.js";
import { passesThrough } from "../../flow/runtime/errors.js";
import {
  A2ACallOperation,
  A2ACallStatus,
  type A2ACallRecord,
} from "../../flow/runtime/a2a-calls.js";
import { SystemClock } from "../../infrastructure/clock.js";
import { agentNameOf, type A2AClientCall } from "./a2a-client-options.js";
import { a2aClientServicesOf } from "./a2a-client-services.js";

/**
 * The calls of an `A2AClient` recorded with the step that made them (#1586): `execute`, `send`, `reply`, `getTask`,
 * `cancel` and `agentCard` each leave one `A2ACallRecord` — its input and the answer settled, or how it failed — on
 * the frame's services (`recordA2ACall`), which keep it with the step's visit. Outside a step, or where the step keeps no
 * calls (a unit runner), a call just runs. A hand-over, a lost lease, a cancel, a limit and a pause are no failure of
 * the agent and record nothing.
 */

const isNoAgentFailure = (error: unknown): boolean =>
  passesThrough(error) ||
  isHandedOver(error) ||
  error instanceof ExecutionLeaseLostError ||
  error instanceof ExecutionError.Fenced;

/** What a call's record keeps of it, from the arguments the method was called with. */
interface Facts {
  readonly input: unknown;
  readonly taskId?: string;
  readonly key?: string | undefined;
  readonly contextId?: string | undefined;
}

type Method = (this: object, ...args: never[]) => Promise<unknown>;

/** What a record keeps of a call's options: its key and the conversation it continues. */
const namedOf = (call: unknown): Pick<Facts, "key" | "contextId"> => {
  const { key, contextId } = (call as A2AClientCall | undefined) ?? {};
  return { key, contextId };
};

/** How each recorded method's arguments read as the record's facts. */
const FACTS: Readonly<Record<A2ACallOperation, (args: readonly unknown[]) => Facts>> = {
  [A2ACallOperation.Execute]: ([input, call]) => ({ input, ...namedOf(call) }),
  [A2ACallOperation.Send]: ([message, call]) => ({ input: message, ...namedOf(call) }),
  [A2ACallOperation.Reply]: ([taskId, answer, call]) => ({
    input: { taskId, answer },
    taskId: taskId as string,
    ...namedOf(call),
  }),
  [A2ACallOperation.GetTask]: ([taskId]) => ({ input: { taskId }, taskId: taskId as string }),
  [A2ACallOperation.Cancel]: ([taskId]) => ({ input: { taskId }, taskId: taskId as string }),
  [A2ACallOperation.AgentCard]: () => ({ input: {} }),
};

/** One call, run and recorded. */
async function recorded(
  client: object,
  operation: A2ACallOperation,
  args: readonly unknown[],
  run: () => Promise<unknown>,
): Promise<unknown> {
  const frame = currentFrame();
  if (frame?.services.recordA2ACall === undefined) return run();
  const record = frame.services.recordA2ACall;
  const clock = a2aClientServicesOf(frame.execution.tenant.application)?.clock ?? new SystemClock();
  const startedAt = clock.now();
  const facts = FACTS[operation](args);
  const base = (): Omit<A2ACallRecord, "status"> => ({
    step: stepRecordOf(frame.step),
    agent: agentNameOf(client.constructor, client.constructor.name),
    operation,
    ...(facts.taskId === undefined ? {} : { taskId: facts.taskId }),
    ...(facts.key === undefined ? {} : { key: facts.key }),
    ...(facts.contextId === undefined ? {} : { contextId: facts.contextId }),
    input: facts.input,
    startedAt: startedAt.toISOString(),
    endedAt: clock.now().toISOString(),
  });
  try {
    const output = await run();
    record({ ...base(), status: A2ACallStatus.Succeeded, output });
    return output;
  } catch (error) {
    if (!isNoAgentFailure(error))
      record({ ...base(), status: A2ACallStatus.Failed, error: errorRecordOf(error) });
    throw error;
  }
}

/** A dry run answers a typed `execute` of a peer that can write (#1708) before it is made: `undefined` for any other call, and outside a dry run (`dryRunPeer` answers nothing there). */
function dryRunExecute(client: object, operation: A2ACallOperation, args: readonly unknown[]) {
  if (operation !== A2ACallOperation.Execute) return undefined;
  const output = (client as { readonly contract?: { readonly output?: DtoClass } }).contract
    ?.output;
  if (output === undefined) return undefined;
  return dryRunPeer(client, output, args[0], namedOf(args[1]).contextId);
}

/** Makes every `execute`, `send`, `reply`, `getTask`, `cancel` and `agentCard` of `client` record its call. */
export function recordA2ACalls(client: { readonly prototype: object }): void {
  const proto = client.prototype as Record<string, Method>;
  for (const operation of Object.values(A2ACallOperation)) {
    const original = proto[operation];
    if (original === undefined) continue;
    proto[operation] = async function (this: object, ...args: never[]): Promise<unknown> {
      // a dry run's answer is no call made: nothing is recorded, so no replay can take it for a real one
      const answered = await dryRunExecute(this, operation, args);
      if (answered !== undefined) return answered.value;
      return recorded(this, operation, args, () => original.apply(this, args));
    };
  }
}
