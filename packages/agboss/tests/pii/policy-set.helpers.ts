import { componentOf } from "../../src/components/metadata.js";
import type { Class } from "../../src/components/injection.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";

/** The set of `classes`, each an instance of its own under the key `k`. */
export function policySetOf(...classes: Class[]): PiiPolicySet {
  const policies = classes.map((cls) => {
    const component = componentOf(cls);
    if (component?.kind !== "pii-policy") throw new Error(`${cls.name} is no PII policy`);
    const instance = new (cls as new () => object)();
    return runtimePolicyOf({ meta: component.meta, instance, key: "k" });
  });
  return new PiiPolicySet(policies, "field-key");
}
