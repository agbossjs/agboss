import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import { inTenant } from "../../src/flow/context/tenant-scope.js";
import { tokenOf } from "../../src/pii/tokens.js";

/** The token a run makes of a value: a run whose caller names no tenant is the default tenant's. */
export const runTokenOf = (
  label: string,
  value: string,
  key: string,
  tenantId = DEFAULT_TENANT_ID,
): string => inTenant(tenantId, () => tokenOf(label, value, key, {}));
