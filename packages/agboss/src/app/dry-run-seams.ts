import { currentFrame } from "../flow/context/frame.js";
import {
  IdempotencyRunStatus,
  type IdempotencyRunOutcome,
} from "../infrastructure/fenced-effect.repository.js";
import {
  OutboundCallSendStatus,
  type IdempotencySendOptions,
  type OutboundCallOutcome,
} from "./outbound-call-types.js";
import { inEffectScope } from "./effect-guard.js";
import {
  currentDryRunScope,
  DryRunInterceptedSignal,
  mockedValue,
  mockOf,
  unstubbedWrite,
  type DryRunScope,
  type EffectFacts,
} from "./dry-run-scope.js";
import type { SimulatedEffectKind } from "./simulate-types.js";

/**
 * What a dry run answers at an `Idempotency` call (#1620, ADR-0046): the callbacks (`execute`,
 * `send`, `fn`) never run. The call's own facts are recorded; the answer is, in order, the caller's
 * `mocks.idempotency[name]`, the call's `simulate` callback (run read-only, so it may look but
 * not write), or — nothing answering — the call unwinds its step with a signal the step answers
 * from its output DTO (`onUnstubbedWrite: "fail"`: `SimulationError.UnstubbedWrite`). A second call of
 * one key in the run is its first call's answer (`"idempotency-replayed-in-run"`).
 */

/** An `Idempotency` call as a dry run sees it. */
export interface SeamCall {
  readonly kind: Extract<SimulatedEffectKind, "run-once" | "send-once" | "fenced">;
  readonly name: string;
  readonly businessKey?: string | undefined;
  readonly target?: string | undefined;
  readonly operation?: string | undefined;
  readonly input?: unknown;
  readonly simulate?: (() => unknown) | undefined;
}

const DECLARED = {
  "run-once": "writes-db",
  "send-once": "writes-external",
  fenced: "writes-idempotent",
} as const;

/** What one call is, in a run: its kind, name and business key — or, with none, its step. */
function replayKeyOf(call: SeamCall): string {
  const owner = call.businessKey ?? JSON.stringify(currentFrame()?.step.idempotencyKey ?? null);
  return JSON.stringify([call.kind === "send-once" ? "send" : "run", call.name, owner]);
}

/** A value as plain JSON: what a real call would have stored and given back. */
const plain = (value: unknown): unknown =>
  value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown);

/** The answer of an `Idempotency` call under a dry run: its value, how it was made. */
export async function simulatedSeam(run: DryRunScope, call: SeamCall): Promise<unknown> {
  const facts = (extra: Partial<EffectFacts> & Pick<EffectFacts, "resolution">): EffectFacts => ({
    kind: call.kind,
    component: currentFrame()?.step.nodeId ?? call.name,
    seamName: call.name,
    declaredEffect: DECLARED[call.kind],
    ...(call.businessKey === undefined ? {} : { businessKey: call.businessKey }),
    ...(call.target === undefined ? {} : { target: call.target }),
    ...(call.operation === undefined ? {} : { operation: call.operation }),
    input: call.input,
    ...extra,
  });
  const key = replayKeyOf(call);
  if (run.replays.has(key)) {
    const value = run.replays.get(key);
    run.record(
      facts({ resolution: "idempotency-replayed-in-run", output: value, hasOutput: true }),
    );
    return plain(value);
  }
  const mock = mockOf(run.options.mocks.idempotency, call.name);
  const answered = await answerOf(call, mock);
  if (answered === undefined) {
    const unanswered = facts({ resolution: "schema-synthesized" });
    if (run.options.onUnstubbedWrite === "fail") throw unstubbedWrite(unanswered);
    throw new DryRunInterceptedSignal(run.record(unanswered));
  }
  const value = plain(answered.value);
  run.replays.set(key, value);
  run.record(facts({ resolution: answered.resolution, output: value, hasOutput: true }));
  return plain(value);
}

async function answerOf(
  call: SeamCall,
  mock: ReturnType<typeof mockOf>,
): Promise<
  { readonly value: unknown; readonly resolution: "mock" | "idempotency-simulate" } | undefined
> {
  if (mock !== undefined)
    return { value: await mockedValue(mock.mock, call.input), resolution: "mock" };
  if (call.simulate === undefined) return undefined;
  // read-only: the guard of `reconcile` refuses every write, at the call that makes it
  const value = await inEffectScope("reconcile", call.name, call.simulate);
  return { value, resolution: "idempotency-simulate" };
}

/** `runOnce` under a dry run: the answer as the outcome of a call that ran; `undefined` outside one. */
export function dryRunOnce<TResult>(
  name: string,
  businessKey: string | undefined,
  simulate: (() => unknown) | undefined,
): Promise<IdempotencyRunOutcome<TResult>> | undefined {
  const run = currentDryRunScope();
  if (run === undefined) return undefined;
  return simulatedSeam(run, { kind: "run-once", name, businessKey, simulate }).then((result) => ({
    status: IdempotencyRunStatus.Ran,
    result: result as TResult,
    token: 0,
  }));
}

/** `fenced` under a dry run: the answer of its `simulate`; `undefined` outside one. */
export function dryFenced<TResult>(
  name: string,
  simulate: (() => unknown) | undefined,
): Promise<TResult> | undefined {
  const run = currentDryRunScope();
  if (run === undefined) return undefined;
  return simulatedSeam(run, { kind: "fenced", name, simulate }) as Promise<TResult>;
}

/** `sendOnce` under a dry run: the answer as the outcome of a call that was sent; `undefined` outside one. */
export function drySendOnce<TRequest, TResult>(
  options: IdempotencySendOptions<TRequest, TResult>,
): Promise<OutboundCallOutcome<TResult>> | undefined {
  const run = currentDryRunScope();
  if (run === undefined) return undefined;
  const { name, key, target, request, simulate } = options;
  return simulatedSeam(run, {
    kind: "send-once",
    name,
    businessKey: key,
    target,
    operation: options.operation ?? name,
    input: request,
    simulate: simulate === undefined ? undefined : () => simulate(request),
  }).then((result) => ({
    status: OutboundCallSendStatus.Sent,
    result: result as TResult,
    attempt: 1,
    idempotencyKey: "dry-run",
  }));
}
