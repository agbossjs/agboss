/**
 * #1619: a message goes out a second time only to an agent that runs it once. The agents listen on a real socket and count what
 * they run. An AGBoss listener keeps a message under its caller's owner: `mesh:<name>` for a signed caller, whatever its
 * credential and its key; a new owner for each message of a caller that names none, so a repeat finds nothing there.
 */
import { createPublicKey } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { HOW_TO_TRUST } from "../../../src/a2a/client/a2a-reconcile.js";
import { OutboundCallError } from "../../../src/core/error-families/effect-errors.js";
import { currentFrame, runInFrame } from "../../../src/flow/context/frame.js";
import { OutboundCallRepository } from "../../../src/index.js";
import { admitMeshHttp } from "../../../src/mesh/mesh-http-admission.js";
import { signMeshHttp } from "../../../src/mesh/mesh-http.js";
import { MeshInboundMode } from "../../../src/mesh/mesh.decorator.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { TestStore } from "../../environments/support/rotating.js";
import { MESH_DEFAULTS } from "../../helpers/mesh-settings.js";
import { meshKeyPair } from "../fixtures/mesh-keys.js";
import { peer } from "../mesh/fixtures/peer/peer.application.js";
import { ANONYMOUS, asked, askedPeerPerTest, CALLER, TENANT_KEY } from "./support/asked-peer.js";

askedPeerPerTest();

describe("#1619: a message whose outcome is unknown, to a declared AGBoss application", () => {
  it.each([
    ["an anonymous caller, after a 401", 401, ANONYMOUS],
    ["an anonymous caller, after a 503", 503, ANONYMOUS],
    ["a tenant's key, after a 401", 401, TENANT_KEY],
    ["a tenant's key, after a 503", 503, TENANT_KEY],
  ])("%s: sent once, run once, it may have run", async (_name, status, gate) => {
    const { sends, runs, errors } = await asked(status, gate, false);

    expect([sends, runs]).toEqual([1, 1]);
    expect(errors[0]).toBeInstanceOf(OutboundCallError.Unreconciled);
    expect((errors[0] as OutboundCallError.Unreconciled).detail).toContain(HOW_TO_TRUST);
  });

  it.each([
    ["a 401, no authenticator", 401, ANONYMOUS],
    ["a 503, no authenticator", 503, ANONYMOUS],
    ["a 401, a tenant's key beside the signature", 401, TENANT_KEY],
  ])("a signed caller, after %s: sent twice, run once, answered", async (_name, status, gate) => {
    const { sends, runs, errors, replies } = await asked(status, gate, true);

    expect([sends, runs]).toEqual([2, 1]);
    expect(errors).toEqual([]);
    expect(replies).toEqual([{ text: expect.stringContaining("answered pay invoice 7") }]);
  });

  it("a signed caller whose token a 401 renews: the same message with the new token, run once", async () => {
    const credential = new TestStore("k1");
    const { credentials, runs, errors } = await asked(401, TENANT_KEY, true, { credential });

    // the third is the call's own retry: none was needed
    expect(credentials).toEqual(["Bearer k1", "Bearer k2"]);
    expect([runs, errors]).toEqual([1, []]);
  });

  it("a step that ends while its call is made ready: nothing leaves; run again, the message is signed and run once", async () => {
    let reached = (): void => undefined;
    let release = (): void => undefined;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ended: unknown;
    let runsOfEnded: number | undefined;
    const { sends, runs, errors } = await asked(503, ANONYMOUS, true, {
      onStarted: (app) => {
        const calls = app.resolve(OutboundCallRepository);
        const save = calls.saveIfAbsent.bind(calls);
        // the intent's write takes until after the step's end
        vi.spyOn(calls, "saveIfAbsent").mockImplementationOnce(async (...intent) => {
          reached();
          await released;
          return save(...intent);
        });
      },
      calling: async (call) => {
        const step = currentFrame();
        if (step === undefined) throw new Error("the tool runs in no step");
        let made: Promise<unknown> = Promise.resolve();
        const sibling = waiting.then(() => Promise.reject(new Error("the sibling failed")));
        const run = runInFrame(step, () => {
          made = call().catch((error: unknown) => error);
          return Promise.all([made, sibling]);
        });
        await expect(run).rejects.toThrow("the sibling failed");
        release();
        ended = await made;
        runsOfEnded = peer.runs.length;
        return runInFrame(step, call);
      },
    });

    expect(runsOfEnded).toBe(0);
    expect(ended).toMatchObject({ code: "a2a.unavailable", sent: false });
    // the step's second run: its first answer is lost, and the repeat finds the message
    expect([sends, runs]).toEqual([2, 1]);
    expect(errors).toEqual([]);
  });

  it("a signed caller has one owner before and after its key rotated: the name, not the key", async () => {
    const next = meshKeyPair();
    const clock = new VirtualClock();
    const kept = new Set<string>();
    const receiver = {
      ...MESH_DEFAULTS,
      ...{ application: "b", clock, inboundMode: MeshInboundMode.Strict },
      keys: { signingKey: undefined, peers: new Map([["a", [CALLER, next].map(publicOf)]]) },
      peers: new Map([["a", { propagateTenant: false }]]),
      requests: () => ({
        saveIfAbsent: ({ idempotencyKey }: { idempotencyKey: string }) =>
          Promise.resolve(!kept.has(idempotencyKey) && kept.add(idempotencyKey).size > 0),
      }),
    };
    const request = { audience: "b", method: "POST", url: "https://b.example/a2a", body: "{}" };
    const admittedWith = ({ privateKey }: typeof next) => {
      const keys = { signingKey: privateKey, peers: new Map() };
      const signer = { ...MESH_DEFAULTS, application: "a", clock, keys };
      const header = signMeshHttp(signer, request);
      const received = { header, method: "POST", path: "/a2a", body: "{}" };
      return admitMeshHttp(receiver as never, received, undefined);
    };

    expect(await admittedWith(CALLER)).toMatchObject({ kind: "peer", ownerId: "mesh:a" });
    expect(await admittedWith(next)).toMatchObject({ kind: "peer", ownerId: "mesh:a" });
    // a key the agent does not list is refused before anything runs
    expect(await admittedWith(meshKeyPair())).toMatchObject({ kind: "refused", status: 401 });
  });
});

const publicOf = ({ publicPem }: ReturnType<typeof meshKeyPair>) => createPublicKey(publicPem);
