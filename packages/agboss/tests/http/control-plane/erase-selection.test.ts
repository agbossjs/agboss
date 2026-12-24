/**
 * #1626 (review r3: G3): an erasure cannot be undone, so its selection names exactly one thing — an owner, a thread, an
 * actor or the whole tenant — and no option that its selection would ignore.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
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
const erase = (selection: object, more: object = {}) =>
  post(served, "/control/v1/erase", TOKENS.eraser, {
    selection: { tenantId: "acme", ...selection },
    ...more,
  });

it.each([
  [{ ownerId: "u", actorId: "a" }, {}],
  [{ threadId: "t", actorId: "a" }, {}],
  [{ ownerId: "u", threadId: "t" }, {}],
  [{ ownerId: "u", threadId: "t", actorId: "a" }, {}],
  [{ ownerId: "u" }, { wholeTenant: true }],
  [{}, {}],
  [{ ownerId: "u" }, { anonymiseOrgId: true }],
  [{ threadId: "t" }, { reassignOpenPausesTo: "boss" }],
  [{}, { wholeTenant: true, reassignOpenPausesTo: "boss" }],
])("G3: %j %j is 400 and nothing is erased", async (selection, more) => {
  for (const dryRun of [true, false]) {
    const answer = await erase(selection, { ...more, dryRun });
    expect([answer.status, answer.body.error?.code]).toEqual([400, "control.body-invalid"]);
  }
  expect(fake.calls).toEqual([]);
});

it.each([
  [{ ownerId: "u" }, {}],
  [{ threadId: "t" }, { anonymiseOrgId: false }],
  [{ actorId: "a" }, { anonymiseOrgId: true, reassignOpenPausesTo: "boss" }],
  [{}, { wholeTenant: true }],
])("G3: %j %j names one thing and is passed on", async (selection, more) => {
  expect((await erase(selection, more)).status).toBe(200);
  expect(fake.calls[0]?.args[0]).toEqual({ tenantId: "acme", ...selection });
});
