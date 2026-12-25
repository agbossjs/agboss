/**
 * #1626, #1520: a pause is changed remotely as the token's operator. `--any-assignee` goes with the call: the control plane
 * takes it from a token that was granted `override-assignee`. What would drop the pause's organisation is refused before anything
 * is sent, never left out: an operator who asked for it must not learn from a refusal of the application that it was not passed on.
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
    "%s refuses anyOrg and sends nothing, and sends anyAssignee",
    async (name) => {
      const { calls, remote } = surface();
      const call = (request: object, caller: object) => async () =>
        remote[name](asFixture<never>({ pauseId: "p1", ...request }), asFixture<never>(caller));

      await expect(call({ anyOrg: true }, ANN)()).rejects.toMatchObject({
        code: "remote.option-unsupported",
        message: expect.stringContaining("--any-org") as string,
      });
      expect(calls).toEqual([]);

      await call({}, ANN)();
      await call({}, { ...ANN, anyAssignee: true })();
      expect(calls).toMatchObject([
        { method: "POST", expectedActor: ANN.actor },
        { method: "POST", expectedActor: ANN.actor, body: { anyAssignee: true } },
      ]);
      expect(calls[0]?.body).not.toHaveProperty("anyAssignee");
    },
  );
});
