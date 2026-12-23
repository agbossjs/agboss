import { recordOptionKeys } from "../../components/option-keys.js";
import { CONTROL_PLANE_AUTHENTICATOR_KEYS } from "../../components/option-lists/infrastructure.js";
import type { Class, ResolvedAll, Token } from "../../components/injection.js";
import { componentOf, recordComponent } from "../../components/metadata.js";
import { resolvedName } from "../../flow/names.js";
import type { ControlPlaneAuthenticatorHandler } from "./auth-result.js";

/**
 * `@ControlPlaneAuthenticator` (#1626): who calls the control plane, written by the application. Listed in
 * `@Application({ services })` and named by `controlPlaneHttpListener(app, { authenticator })`, which takes the instance
 * from the application's container and asks it on every request — symmetric with `@HttpAuthenticator`, but its
 * answer is a `ControlPlaneAuthResult`: a principal with roles and tenants.
 */

/** `@ControlPlaneAuthenticator({ … })` options. */
export interface ControlPlaneAuthenticatorOptions<
  TDeps extends readonly Token[] = readonly Token[],
> {
  /** Kebab-case; the class name in kebab-case when left out. */
  readonly name?: string;
  readonly description?: string;
  /** Constructor dependencies, in order; checked against the constructor by the compiler. */
  readonly deps?: TDeps;
}

/** What `@ControlPlaneAuthenticator` records about a class. */
export interface ControlPlaneAuthenticatorMeta {
  readonly name: string;
  readonly description?: string;
  readonly deps: readonly Token[];
}

/** `@ControlPlaneAuthenticator()` on a class with `authenticate(request)`. */
export function ControlPlaneAuthenticator<const TDeps extends readonly Token[] = []>(
  options: ControlPlaneAuthenticatorOptions<TDeps> = {},
) {
  return <TClass extends new (...args: ResolvedAll<TDeps>) => ControlPlaneAuthenticatorHandler>(
    value: TClass,
  ): TClass => {
    recordOptionKeys(value, "ControlPlaneAuthenticator", options, CONTROL_PLANE_AUTHENTICATOR_KEYS);
    const { description } = options;
    const meta = { name: resolvedName(options.name, value), deps: options.deps ?? [] };
    recordComponent(value, {
      kind: "control-plane-authenticator",
      meta: description === undefined ? meta : { ...meta, description },
    });
    return value;
  };
}

/** What `@ControlPlaneAuthenticator` recorded on a class; `undefined` for any other. */
export function controlPlaneAuthenticatorOf(cls: Class): ControlPlaneAuthenticatorMeta | undefined {
  const component = componentOf(cls);
  return component?.kind === "control-plane-authenticator" ? component.meta : undefined;
}
