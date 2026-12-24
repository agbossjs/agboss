import type { TestEnvironment } from "./environment.js";

/**
 * The call's options with the test's tenant and execution values (`testWith(App, { tenant, execution })`)
 * where the call names none.
 */
export function withSuiteTenant<TOptions extends readonly unknown[]>(
  environment: TestEnvironment,
  options: TOptions,
): TOptions {
  const { tenant, execution } = environment;
  const [first] = options as readonly (Readonly<Record<string, unknown>> | undefined)[];
  const defaults = {
    ...(tenant === undefined || first?.tenant !== undefined ? {} : { tenant }),
    ...(execution === undefined || first?.execution !== undefined ? {} : { execution }),
  };
  if (Object.keys(defaults).length === 0) return options;
  return [{ ...first, ...defaults }] as unknown as TOptions;
}
