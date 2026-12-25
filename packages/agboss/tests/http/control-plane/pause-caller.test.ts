/**
 * #1626, #1520: who a pause's change is made as. The application holds an operator to the pause's assignees and its
 * organisation like anybody else: the plane passes the principal and the tenant and no override, but for `anyAssignee` of a
 * caller who was granted `override-assignee`, and tells the application's refusal as a refusal. One test per rule.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PauseError } from "../../../src/core/error-families/pause-errors.js";
import { pauseKeyOf } from "../../../src/infrastructure/pause-key.js";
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

/** What would override the organisation rule, is no flag, claim a membership, or name another person. */
const CLAIMS: readonly Readonly<Record<string, unknown>>[] = [
  { anyAssignee: "true" },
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
        for (const token of [TOKENS.operator, TOKENS.admin, TOKENS.overrider])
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

describe("#1626: anyAssignee, the override of a pause's assignees", () => {
  const ASSIGNED = { pauseId: "p1", assignees: ["U-ANN", "U-BEN"], assigneeGroups: ["C-1"] };
  const audits = async () => {
    const found = () => fake.lines.filter((line) => line.code === "control.audit");
    await vi.waitFor(() => {
      expect(found()).toHaveLength(2);
    });
    return found().map((line) => line.attributes);
  };
  beforeEach(() => {
    fake.outcomes.set("storedPauses", [
      { ...ASSIGNED, assigneeOrgId: "T-1", channel: "review-channel" },
    ]);
  });

  it.each(ROUTES)(
    "%s %j: refused to every role and to a grant without the right to answer, before the application is asked",
    async (verb, body) => {
      const { operator, admin, viewingOverrider } = TOKENS;
      for (const token of [operator, admin, viewingOverrider])
        expect(await post(served, path(verb), token, { ...body, anyAssignee: true })).toMatchObject(
          { status: 403, body: { error: { code: "control.capability-forbidden" } } },
        );
      expect(fake.calls).toEqual([]);
    },
  );

  it.each(ROUTES)("%s %j: anyAssignee: false is no override", async (verb, body, method) => {
    await post(served, path(verb), TOKENS.operator, { ...body, anyAssignee: false });
    expect(fake.calls.map((call) => [call.method, call.args[1]])).toStrictEqual([
      [method, { actor: { id: "sre-olga" } }],
    ]);
  });

  it.each(ROUTES)(
    "%s %j: with the grant it reaches the application, and both entries say so and name whom it passed over by a pseudonym",
    async (verb, body, method) => {
      const asked = { ...body, tenantId: "acme", anyAssignee: true };
      expect((await post(served, path(verb), TOKENS.overrider, asked)).status).toBe(200);
      expect(fake.calls.map((call) => call.method)).toEqual(["storedPauses", method]);
      expect(fake.calls[0]?.args.slice(0, 2)).toMatchObject(["acme", { pauseId: "p1" }]);
      expect(fake.calls[1]?.args[1]).toStrictEqual({
        tenantId: "acme",
        actor: { id: "sre-ova" },
        anyAssignee: true,
      });
      const said = await audits();
      for (const entry of said)
        expect(entry).toMatchObject({
          action: `pauses.${verb}`,
          actorId: "sre-ova",
          pauseKey: pauseKeyOf("acme", "p1"),
          anyAssignee: true,
          bypassedAssignees: expect.stringMatching(
            /^\["[0-9a-f]{16}","[0-9a-f]{16}"\]$/u,
          ) as string,
          bypassedAssigneeCount: 2,
          bypassedAssigneeGroups: '["C-1"]',
          bypassedAssigneeGroupCount: 1,
          bypassedOrgId: "T-1",
          bypassedChannel: "review-channel",
        });
      expect(JSON.stringify(said)).not.toMatch(/U-ANN|U-BEN/u);
    },
  );

  it("an entry holds ten persons at most, and says how many there were", async () => {
    const assignees = Array.from({ length: 12 }, (_, at) => `U-${String(at)}`);
    fake.outcomes.set("storedPauses", [{ pauseId: "p1", assignees }]);
    await post(served, path("answer"), TOKENS.overrider, { reply: "yes", anyAssignee: true });
    const [attempted] = await audits();
    expect(attempted).toMatchObject({ bypassedAssigneeCount: 12 });
    const shown = attempted?.bypassedAssignees;
    expect(JSON.parse(typeof shown === "string" ? shown : "null")).toHaveLength(10);
    expect(attempted).not.toHaveProperty("bypassedAssigneeGroups");
    expect(attempted).not.toHaveProperty("bypassedOrgId");
    expect(attempted).not.toHaveProperty("bypassedChannel");
  });

  it("a pause that is not open names nobody: the application refuses it itself", async () => {
    fake.outcomes.set("storedPauses", []);
    await post(served, path("answer"), TOKENS.overrider, { reply: "yes", anyAssignee: true });
    const [attempted] = await audits();
    expect(attempted).toMatchObject({ anyAssignee: true });
    expect(attempted).not.toHaveProperty("bypassedAssignees");
    expect(fake.calls.map((call) => call.method)).toEqual(["storedPauses", "resume"]);
  });

  it("changes nothing when whom it passes over cannot be read", async () => {
    fake.outcomes.set("storedPauses", new Error("the store is down"));
    const answer = await post(served, path("answer"), TOKENS.overrider, {
      reply: "yes",
      anyAssignee: true,
    });
    expect(answer.status).toBe(500);
    expect(fake.calls.map((call) => call.method)).toEqual(["storedPauses"]);
  });

  it("a dry run asks for the grant as well", async () => {
    fake.outcomes.set("listPauses", { items: [ASSIGNED] });
    const body = { clear: true, dryRun: true, anyAssignee: true };
    expect((await post(served, path("timeout"), TOKENS.admin, body)).status).toBe(403);
    expect((await post(served, path("timeout"), TOKENS.overrider, body)).status).toBe(200);
    expect(fake.calls.map((call) => call.method)).not.toContain("setPauseTimeout");
  });
});
