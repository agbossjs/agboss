/**
 * #1626, #1520: who a pause's change is made as. The application holds an operator to the pause's assignees and its
 * organisation like anybody else: the plane passes the principal and the tenant and no override, takes none from a request, and
 * tells the application's refusal as a refusal. One test per rule.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PauseError } from "../../../src/core/error-families/pause-errors.js";
import { Timeout } from "../../../src/units/index.js";
import { fakeApp, post, serve, TOKENS, type FakeApp, type Served } from "./listener-fixture.js";

let fake: FakeApp;
let served: Served;
beforeEach(async () => {
  fake = fakeApp();
  served = await serve(fake);
});
afterEach(async () => {
  await served.stop();
});

/** Each route that acts on a pause, a body it takes, the public call it makes, and what it asks there of the pause. */
const ROUTES = [
  ["answer", { decision: { ok: true } }, "resume", { decision: { ok: true } }],
  ["answer", { reply: "yes" }, "resume", { reply: "yes" }],
  ["reassign", { assignees: ["a"] }, "reassignPause", { assignees: ["a"] }],
  ["timeout", { clear: true }, "setPauseTimeout", { timeout: Timeout.None }],
] as const;

/** What would override the assignee or the organisation rule, claim a membership, or name another person. */
const CLAIMS: readonly Readonly<Record<string, unknown>>[] = [
  { anyAssignee: true },
  { anyAssignee: false },
  { anyOrg: true },
  { anyOrg: false },
  { groups: ["approvers"] },
  { verifiedGroups: ["approvers"] },
  { orgId: "ops" },
  { actor: { id: "sre-olga" } },
  { actor: { id: "boss", groups: ["approvers"] } },
];

const path = (verb: string) => `/control/v1/pauses/p1/${verb}`;

describe("#1626, #1520: a pause is changed as the operator, with no override", () => {
  it.each(ROUTES)(
    "%s %j: one public call, with the tenant named and the principal's actor and nothing else, an admin's too",
    async (verb, body, method, asked) => {
      for (const token of [TOKENS.operator, TOKENS.admin])
        expect((await post(served, path(verb), token, { ...body, tenantId: "acme" })).status).toBe(
          200,
        );
      expect(fake.calls.map((call) => call.method)).toEqual([method, method]);
      expect(fake.calls.map((call) => call.args[1])).toStrictEqual([
        { tenantId: "acme", actor: { id: "sre-olga" } },
        { tenantId: "acme", actor: { id: "sre-alice", orgId: "ops" } },
      ]);
      expect(fake.calls[0]?.args[0]).toStrictEqual({ pauseId: "p1", ...asked });
    },
  );

  it.each(ROUTES)(
    "%s %j: an override, a membership or an actor in the body is an unknown field, refused and not ignored, an admin's too",
    async (verb, body) => {
      for (const claim of CLAIMS)
        for (const token of [TOKENS.operator, TOKENS.admin])
          expect(
            await post(served, path(verb), token, { ...body, ...claim }),
            JSON.stringify(claim),
          ).toMatchObject({ status: 400, body: { error: { code: "control.body-invalid" } } });
      expect(fake.calls).toEqual([]);
    },
  );

  it.each(ROUTES)(
    "%s %j: the application's refusal of somebody who is no assignee is a refusal, audited with who asked",
    async (verb, body, method) => {
      fake.outcomes.set(
        method,
        new PauseError.PermissionDenied({ message: "pause k1 is assigned to someone else" }),
      );
      const refused = await post(served, path(verb), TOKENS.admin, body);
      expect(refused).toMatchObject({
        status: 409,
        body: { error: { code: "pause.permission-denied" } },
      });
      expect(JSON.stringify(refused.body)).not.toMatch(/someone else|mayHaveRun/u);
      const audits = fake.lines.filter((line) => line.code === "control.audit");
      expect(audits.map((line) => line.attributes)).toMatchObject([
        { phase: "attempted", action: `pauses.${verb}`, actorId: "sre-alice" },
        { phase: "outcome", outcome: "refused", errorCode: "pause.permission-denied" },
      ]);
    },
  );
});
