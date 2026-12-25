/**
 * #1626 on #1520's rule, over a real application: an operator who is no assignee changes nothing on the pause, an admin
 * neither; one who is the assignee does, and one who was granted `override-assignee` and says `anyAssignee`.
 */
import { beforeEach, describe, expect } from "vitest";
import type { AnyTenantApp } from "../../../src/app/types.js";
import { secret } from "../../../src/environments/secret.js";
import { pseudonymizer } from "../../../src/http/control-plane/audit.js";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import { PauseStatus } from "../../../src/index.js";
import { PausedExecutionRepository } from "../../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../../src/testing/index.js";
import type { TestApp } from "../../../src/testing/test-app.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { execute } from "../../helpers/flow.js";
import { logged, recordingLog } from "../../helpers/log.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  resetWorld,
  ReviewStart,
  STORES,
  world,
} from "../../channel-transport/fixtures/channel-answers.fixture.js";
import { listening } from "./application-fixture.js";
import { bearerAuthenticator, post, TOKENS } from "./listener-fixture.js";

sqliteFilePerTest();
beforeEach(resetWorld);

const CHANGES = [
  ["reassign", { assignees: ["sre-olga"] }],
  ["timeout", { timeout: 60_000 }],
  ["answer", { decision: { approved: true } }],
] as const;

/** A key the test knows, so that it names a person as the audit does. */
const KEYED = {
  authenticator: bearerAuthenticator(),
  auditKey: secret("AUDIT"),
  env: { AUDIT: "0123456789-0123456789-0123456789" },
};
const pseudonymOf = pseudonymizer(KEYED, recordingLog().log);

/** The attributes of the `control.audit` entries, oldest first. */
const auditsLogged = () =>
  logged.filter((entry) => entry.code === "control.audit").map((entry) => entry.attributes);

async function reviewedBy(app: TestApp, ...assignees: readonly string[]): Promise<string> {
  world.assignees = assignees.length === 0 ? undefined : assignees;
  await execute(app, ReviewStart, { orderId: "o-1" }, { threadId: "review-1" });
  return world.sent.at(-1)?.pauseId ?? "";
}

describe.each(STORES)(
  "#1626: a pause assigned to a person, on the $store store",
  ({ application }) => {
    const test = testWith(application, { storage: "listed", allowNetwork: ["127.0.0.1"] });

    test("an operator or an admin who is no assignee is refused, and the pause stays as it was", async ({
      app,
    }) => {
      const pauseId = await reviewedBy(app, "U-ANN");
      const served = await listening(controlPlaneHttpListener(asFixture<AnyTenantApp>(app), KEYED));
      try {
        for (const token of [TOKENS.operator, TOKENS.admin])
          for (const [verb, body] of CHANGES)
            expect(
              await post(served, `/control/v1/pauses/${pauseId}/${verb}`, token, body),
            ).toMatchObject({ status: 409, body: { error: { code: "pause.permission-denied" } } });
      } finally {
        await served.stop();
      }
      expect(
        await app.resolve(PausedExecutionRepository).findByTenantIdAndPauseId("default", pauseId),
      ).toMatchObject({ status: PauseStatus.Pending, assignees: ["U-ANN"] });
      expect(world.shipped).toEqual([]);
    });

    test("a granted operator is refused without anyAssignee, and answers with it", async ({
      app,
    }) => {
      const pauseId = await reviewedBy(app, "U-ANN");
      const served = await listening(controlPlaneHttpListener(asFixture<AnyTenantApp>(app), KEYED));
      const [, , [verb, body]] = CHANGES;
      const answer = (more: object) =>
        post(served, `/control/v1/pauses/${pauseId}/${verb}`, TOKENS.overrider, {
          ...body,
          ...more,
        });
      try {
        expect((await answer({})).body.error?.code).toBe("pause.permission-denied");
        expect((await answer({ anyAssignee: true })).status).toBe(200);
      } finally {
        await served.stop();
      }
      expect(world.shipped).toEqual(["o-1"]);
    });

    test.for(CHANGES)(
      "%s with anyAssignee: the audit tells the persons it passed over apart, though the PII policy masks them alike",
      async ([verb, body], { app }) => {
        const persons = ["ann@example.com", "ben@example.com"];
        const pauseId = await reviewedBy(app, ...persons);
        const served = await listening(
          controlPlaneHttpListener(asFixture<AnyTenantApp>(app), KEYED),
        );
        try {
          const url = `/control/v1/pauses/${pauseId}/${verb}`;
          const asked = { ...body, anyAssignee: true };
          expect((await post(served, url, TOKENS.overrider, asked)).status).toBe(200);
        } finally {
          await served.stop();
        }
        const audits = auditsLogged();
        expect(audits).toHaveLength(2);
        for (const entry of audits) {
          expect(entry).toMatchObject({
            anyAssignee: true,
            bypassedAssignees: JSON.stringify(persons.map((id) => pseudonymOf("default", id))),
            bypassedAssigneeCount: 2,
            bypassedChannel: "review-channel",
          });
        }
        for (const person of persons) expect(JSON.stringify(audits)).not.toContain(person);
      },
    );

    test("a pause of nobody whose channel serves another organisation: the override passes that over and names the channel", async ({
      app,
    }) => {
      world.verifies = { orgId: "T-1" };
      const pauseId = await reviewedBy(app);
      const served = await listening(controlPlaneHttpListener(asFixture<AnyTenantApp>(app), KEYED));
      const [, , [verb, body]] = CHANGES;
      const answer = (more: object) =>
        post(served, `/control/v1/pauses/${pauseId}/${verb}`, TOKENS.overrider, {
          ...body,
          ...more,
        });
      try {
        expect((await answer({})).body.error?.code).toBe("pause.permission-denied");
        expect((await answer({ anyAssignee: true })).status).toBe(200);
      } finally {
        await served.stop();
      }
      expect(auditsLogged().at(-1)).toMatchObject({
        anyAssignee: true,
        bypassedChannel: "review-channel",
      });
    });

    test("the operator the pause is assigned to answers it", async ({ app }) => {
      const pauseId = await reviewedBy(app, "sre-olga");
      const served = await listening(controlPlaneHttpListener(asFixture<AnyTenantApp>(app), KEYED));
      try {
        const [, , [verb, body]] = CHANGES;
        const answer = await post(
          served,
          `/control/v1/pauses/${pauseId}/${verb}`,
          TOKENS.operator,
          body,
        );
        expect(answer.status).toBe(200);
      } finally {
        await served.stop();
      }
      expect(world.shipped).toEqual(["o-1"]);
    });
  },
);
