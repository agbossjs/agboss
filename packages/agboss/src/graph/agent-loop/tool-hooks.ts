import { ValidationError } from "../../core/error-families/effect-errors.js";
import { pathOf, invalidDto } from "../../dto/errors.js";
import { validate } from "../../dto/schema.js";
import type { DtoClass } from "../../dto/types.js";
import {
  decisionGuideOf,
  decisionInputOf,
  decisionTextOf,
  isToolCallDecision,
  outcomeOf,
  ToolCallOutcome,
  withToolType,
  type ToolCallDecision,
} from "../../tool-interceptors/decision.js";
import type { RuntimeToolInterceptor } from "../../tool-interceptors/runtime.js";
import { takenGuideOf } from "../../tools/index.js";
import type { Before } from "./tool-interception.js";
import {
  called,
  contextOf,
  dtosOf,
  InterceptorFailure,
  methodOf,
  type CallSite,
} from "./tool-hook-parts.js";

export { InterceptorFailure, messageOf } from "./tool-hook-parts.js";
import { ToolCallStopKind } from "./tool-stops.js";

/**
 * The hooks of one call's interceptor chain (#384, #1295): `before` in list order, `after` in reverse.
 */
/** A DTO instance of valid raw data; none when it is not valid. */
function hydrated(
  dto: DtoClass | undefined,
  raw: unknown,
): { readonly value: unknown } | undefined {
  if (dto === undefined) return { value: raw };
  try {
    return { value: validate(dto, raw) };
  } catch (error) {
    if (error instanceof ValidationError.DtoInvalid) return undefined;
    throw error;
  }
}

/** What a before hook decided, read: a decision, or the failure of an interceptor that gave none. */
function decisionOf(
  interceptor: RuntimeToolInterceptor,
  hook: string,
  decision: unknown,
): ToolCallDecision<unknown> {
  if (isToolCallDecision(decision)) return decision;
  throw new InterceptorFailure(
    interceptor.name,
    new TypeError(
      `${hook} returned no ToolCallDecision — return ToolCallDecision.allow(), .allow({ input }), .reply(message) or .block(reason)`,
    ),
  );
}

/** The decision's end of the chain, if it is one; an `allow({ input })` is read by the caller. */
function endOf(interceptor: RuntimeToolInterceptor, decision: ToolCallDecision<unknown>) {
  const outcome = outcomeOf(decision);
  if (outcome === ToolCallOutcome.Reply)
    return { kind: "replied", message: decisionTextOf(decision) } as const;
  if (outcome === ToolCallOutcome.Block) {
    const stop = { kind: ToolCallStopKind.Blocked, interceptor: interceptor.name };
    return { kind: "stopped", stop: { ...stop, reason: decisionTextOf(decision) } } as const;
  }
  return undefined;
}

/** The arguments an `allow({ input })` gives, validated against the tool's input again. */
function rewritten(
  interceptor: RuntimeToolInterceptor,
  site: CallSite,
  decision: ToolCallDecision<unknown>,
  current: unknown,
): unknown {
  const given = decisionInputOf(decision);
  if (given === undefined) return current;
  const parsed = site.tool.input.safeParse(given.value);
  if (parsed.success) return given.value;
  const issues = parsed.error.issues.map((issue) => ({
    path: pathOf(issue.path),
    reason: issue.message,
  }));
  throw new InterceptorFailure(
    interceptor.name,
    invalidDto({ dto: `${site.tool.name} input from a before hook`, issues }),
  );
}

/** The `before` hooks, outer first, `beforeAnyTool` before the tool's own method. */
export async function before(
  chain: readonly RuntimeToolInterceptor[],
  site: CallSite,
  input: unknown,
): Promise<Before> {
  const { input: inputDto } = dtosOf(site.type);
  let current = input;
  const guides: string[] = [];
  for (const interceptor of chain) {
    const hooks: { name: string; run: () => unknown }[] = [];
    if (interceptor.instance.beforeAnyTool !== undefined) {
      const any = methodOf(interceptor.instance, "beforeAnyTool");
      hooks.push({ name: "beforeAnyTool", run: () => any(contextOf(site, current)) });
    }
    if (interceptor.beforeMethod !== undefined) {
      const name = interceptor.beforeMethod;
      const own = methodOf(interceptor.instance, name);
      hooks.push({
        name,
        run: () => {
          // a method taking no input runs before the validation; one taking it is given the DTO
          if (own.length === 0) return own();
          const dto = hydrated(inputDto, current);
          // invalid arguments go the tool's own way: the model reads the invalid-input error
          return dto === undefined ? SKIPPED : own(dto.value);
        },
      });
    }
    for (const hook of hooks) {
      const produced = await called(interceptor, hook.run);
      if (produced === SKIPPED) continue;
      const decision = decisionOf(interceptor, hook.name, produced);
      const ended = endOf(interceptor, decision);
      if (ended !== undefined) return { ended };
      current = rewritten(interceptor, site, decision, current);
      const guide = decisionGuideOf(decision);
      if (guide !== undefined) guides.push(guide);
    }
  }
  return { input: current, guides };
}

const SKIPPED = Symbol("skipped");

/** What the `after` hooks gave: the output its model reads and the guides they attached (#1527). */
export interface GuidedOutput {
  readonly value: unknown;
  readonly guides: readonly string[];
}

/**
 * The output a hook gave, validated against the tool's output — its guide (`withToolGuide`, #1527)
 * taken off first and kept in `guides`, so the next hook and the model's data see the pure DTO.
 */
function validOutput(
  interceptor: RuntimeToolInterceptor,
  site: CallSite,
  produced: unknown,
  guides: string[],
): unknown {
  const { value, guide } = takenGuideOf(produced);
  const parsed = site.tool.output.safeParse(value);
  if (parsed.success) {
    if (guide !== undefined) guides.push(guide);
    return parsed.data;
  }
  const issues = parsed.error.issues.map((issue) => ({
    path: pathOf(issue.path),
    reason: issue.message,
  }));
  throw new InterceptorFailure(
    interceptor.name,
    invalidDto({ dto: `${site.tool.name} output from an after hook`, issues }),
  );
}

/** The `after` hooks, inner first, the tool's own method before `afterAnyTool`. */
export async function after(
  chain: readonly RuntimeToolInterceptor[],
  site: CallSite,
  input: unknown,
  output: unknown,
): Promise<GuidedOutput> {
  const dtos = dtosOf(site.type);
  let current = output;
  const guides: string[] = [];
  for (const interceptor of [...chain].reverse()) {
    if (interceptor.afterMethod !== undefined) {
      const own = methodOf(interceptor.instance, interceptor.afterMethod);
      const given = hydrated(dtos.output, current);
      const seen = hydrated(dtos.input, input);
      if (given === undefined || seen === undefined)
        throw new InterceptorFailure(
          interceptor.name,
          new TypeError(`${site.tool.name}: its input or output does not fit its DTO`),
        );
      const produced = await called(interceptor, () => own(given.value, seen.value));
      current = validOutput(interceptor, site, produced, guides);
    }
    if (interceptor.instance.afterAnyTool !== undefined) {
      const any = methodOf(interceptor.instance, "afterAnyTool");
      const call = { ...contextOf(site, input), output: current };
      const produced = await called(interceptor, () => any(withToolType(call, site.type)));
      current = validOutput(interceptor, site, produced, guides);
    }
  }
  return { value: current, guides };
}
