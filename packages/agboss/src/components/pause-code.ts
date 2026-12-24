import { ComponentKind } from "../flow/runtime/records.js";
import { channelSelectorOf } from "../channels/channel-selector.js";
import { targetNameOf } from "../channels/pause-targets.js";
import { boundedCode, codeSite, type CodeBound } from "../infrastructure/code-timeout.js";
import type { Class } from "./injection.js";
import type { PauseTarget } from "../flow/runtime/pause-channel.js";

/**
 * The code of a pause target outside a step — its hooks and its channel selector — runs against the cascade's
 * timeout (#1462): past it the call fails as `StepError.CodeTimeout` instead of hanging the pause.
 */

/**
 * The target's hook bound to a target instance (#1307c): the target class created by the container's
 * tokens, its `deps` — at app start, so a missing dependency fails there. `undefined` for a hook the target
 * does not have.
 */
export function hookOf(
  cls: Class,
  holder: unknown,
  name: keyof PauseTarget,
  bound: CodeBound,
): ((ctx: never) => Promise<unknown>) | undefined {
  return boundHookOf(cls, holder, Reflect.get(cls.prototype as object, name), bound);
}

/** `hook` called on `holder` against the cascade's timeout, for the target `cls`; `undefined` when it is no function. */
export function boundHookOf(
  cls: Class,
  holder: unknown,
  hook: unknown,
  bound: CodeBound,
): ((ctx: never) => Promise<unknown>) | undefined {
  if (typeof hook !== "function") return undefined;
  return (ctx) =>
    boundedCode(
      codeSite(targetNameOf(cls), "pause-hook", bound),
      ComponentKind.ExternalTask,
      () => Reflect.apply(hook, holder, [ctx]) as unknown,
    );
}

/** The channel a selector picks, its `selectChannel(ctx)` bound by its own `timeout` or the cascade's. */
export function selectOf(
  selector: Class,
  instanceOf: (cls: Class) => unknown,
  bound: CodeBound,
): (ctx: never) => Promise<Class> {
  const meta = channelSelectorOf(selector);
  return (ctx) =>
    boundedCode(
      codeSite(meta?.name ?? selector.name, "channel-selector", bound, meta?.timeout),
      ComponentKind.ExternalTask,
      () =>
        (
          instanceOf(selector) as { selectChannel(ctx: never): Class | Promise<Class> }
        ).selectChannel(ctx),
    );
}
