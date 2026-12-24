/** #1520 with #1774: whom a pause is for — persons, groups, the organisation, its chain of custody — reaches a listing masked, under its tenant's token. */
import { expect, it } from "vitest";
import { listPausesIn } from "../../src/app/pause-listing.js";
import { inTenant } from "../../src/flow/context/tenant-scope.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiAction } from "../../src/pii/actions.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { tokenOf } from "../../src/pii/tokens.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";

const DANA = "dana@acme.com";
const DESK = "desk@acme.com";
const ORG = "org@acme.com";
const KEY = "one-secret";

const mask = observabilityMaskOf(
  new PiiPolicySet([], KEY).withValues(
    [DANA, DESK, ORG].map((value) => ({ label: "email", value, action: PiiAction.tokenize() })),
  ),
);

it.each(["acme", "globex"])("at the tenant %s", async (tenantId) => {
  const token = (value: string): string =>
    inTenant(tenantId, () => tokenOf("email", value, KEY, {}));
  const assignment = { assignees: [DANA], assigneeGroups: [DESK], assigneeOrgId: ORG };
  const pause: PauseRecord = { ...pauseOf("pause-1"), tenantId, ...assignment };
  const page = () => Promise.resolve({ pauses: [pause] });

  const { items } = await listPausesIn(
    {
      pauses: { findPageByTenantId: page, findPageOfAllTenants: page },
      maskOf: () => Promise.resolve(mask),
    },
    { tenantId },
  );

  expect(items[0]).toMatchObject({
    assignees: [token(DANA)],
    assigneeGroups: [token(DESK)],
    assigneeOrgId: token(ORG),
  });
  expect(JSON.stringify(items)).not.toContain("@acme.com");
});
