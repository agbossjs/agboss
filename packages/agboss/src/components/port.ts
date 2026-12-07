import { assertStatement, recordPortEffect, type PortEffectOptions } from "./service-effect.js";
import type { Class } from "./injection.js";

/**
 * An abstract port (`injectAs`, #1324) says what its calls do (#1459): `@Port({ effect: "reads" })`
 * on an abstract class a service implements. A dependency on the port gets the implementation
 * behind a guard of the port's effect alone — a class that serves a reading and a writing port is
 * one class, and each tool sees only what its port says. An implementation's own statement must
 * cover each port it serves (`pure <: reads <: writes-idempotent <: writes-db | writes-external`).
 */
export function Port(options: PortEffectOptions) {
  return <C extends Class>(value: C): C => {
    assertStatement(`@Port ${value.name}`, options);
    recordPortEffect(value, options);
    return value;
  };
}
