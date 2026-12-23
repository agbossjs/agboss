import { AsyncLocalStorage } from "node:async_hooks";
import { context, ROOT_CONTEXT, type Context, type ContextManager } from "@opentelemetry/api";

/**
 * A minimal OpenTelemetry context manager over `AsyncLocalStorage` (what `@opentelemetry/context-async-hooks`
 * is): a test that wants a span to be the active one around some code installs it.
 */
class AlsContextManager implements ContextManager {
  readonly #store = new AsyncLocalStorage<Context>();

  active(): Context {
    return this.#store.getStore() ?? ROOT_CONTEXT;
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.#store.run(ctx, () => fn.call(thisArg, ...args));
  }

  bind<T>(_ctx: Context, target: T): T {
    return target;
  }

  enable(): this {
    return this;
  }

  disable(): this {
    this.#store.disable();
    return this;
  }
}

/** Installs the context manager for the file's tests; the returned function removes it. */
export function installAlsContext(): () => void {
  context.setGlobalContextManager(new AlsContextManager());
  return () => {
    context.disable();
  };
}
