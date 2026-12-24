/**
 * #1626, #1520: a pause is changed remotely as the token's operator. What would override the pause's assignees or its
 * organisation is refused before anything is sent, never dropped: an operator who asked for an override must not learn
 * from a refusal of the application that it was not passed on.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { RemoteCall, RemoteClient } from "../../src/operator/remote-client.js";
import { remoteSurfaceOf } from "../../src/operator/remote-surface.js";

const ANN = { actor: { id: "sre-ann" } };

function surface() {
  const calls: RemoteCall[] = [];
  const client = asFixture<RemoteClient>({
    call: (call: RemoteCall) => {
      calls.push(call);
      return Promise.resolve({});
    },
  });
  return { calls, remote: remoteSurfaceOf(client) };
}

describe("#1626: a remote change of a pause", () => {
  it.each(["answerPause", "reassignPause", "setPauseTimeout"] as const)(
    "%s refuses anyAssignee and anyOrg, and sends nothing",
    async (name) => {
      const { calls, remote } = surface();
      const call = (request: object, caller: object) => async () =>
        remote[name](asFixture<never>({ pauseId: "p1", ...request }), asFixture<never>(caller));

      await expect(call({}, { ...ANN, anyAssignee: true })()).rejects.toMatchObject({
        code: "remote.option-unsupported",
        message: expect.stringContaining("--any-assignee") as string,
      });
      await expect(call({ anyOrg: true }, ANN)()).rejects.toMatchObject({
        code: "remote.option-unsupported",
        message: expect.stringContaining("--any-org") as string,
      });
      expect(calls).toEqual([]);

      await call({}, ANN)();
      expect(calls).toMatchObject([{ method: "POST", expectedActor: ANN.actor }]);
    },
  );
});
