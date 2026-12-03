/** #1401: `agboss check` refuses a durable database with a PII surface and no `piiSecret` (`[pii.secret-required]`), exit 3. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, fixture } from "./agboss.js";

const DURABLE_PII = fixture("cli/durable-pii.application.ts");
const CWD = mkdtempSync(join(tmpdir(), "agboss-check-pii-secret-"));

describe("#1401: agboss check on a durable database with a PII policy and no piiSecret", () => {
  it("[pii.secret-required], naming the policy, exit 3", async () => {
    const called = await agboss(["check", "--application", DURABLE_PII], CWD);

    expect(called.code).toBe(3);
    expect(`${called.stdout}${called.stderr}`).toContain("pii.secret-required");
    expect(`${called.stdout}${called.stderr}`).toContain("MaskEmailPiiPolicy");
  });
});
