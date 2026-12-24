/**
 * #1619: a message goes out a second time only to an agent that runs it once. The agents listen on a real socket and count what
 * they run. An AGBoss listener keeps a message under its caller's owner: `mesh:<name>` for a signed caller, whatever its
 * credential and its key; a new owner for each message of a caller that names none, so a repeat finds nothing there.
 */
import { createPublicKey } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { a2aHttpListener, type A2AHttpListenerOptions } from "../../../src/a2a/a2a-http.js";
import { HOW_TO_TRUST } from "../../../src/a2a/client/a2a-reconcile.js";
import { A2AMesh } from "../../../src/a2a/index.js";
import type { App } from "../../../src/app/types.js";
import { OutboundCallError } from "../../../src/core/error-families/effect-errors.js";
import {
  Application,
  Clock,
  HttpAuthenticator,
  HttpAuthResult,
  HttpSecurity,
} from "../../../src/index.js";
import { admitMeshHttp } from "../../../src/mesh/mesh-http-admission.js";
import { signMeshHttp } from "../../../src/mesh/mesh-http.js";
import { MeshInboundMode } from "../../../src/mesh/mesh.decorator.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { MESH_DEFAULTS } from "../../helpers/mesh-settings.js";
import { until } from "../../helpers/until.js";
import { meshEnvOf, meshKeyPair, meshOf } from "../fixtures/mesh-keys.js";
import {
  peer,
  PeerA2AExpose,
  PeerWorkflow,
  resetPeer,
  SharedTestClock,
} from "../mesh/fixtures/peer/peer.application.js";
import { callerOf } from "./fixtures/caller.js";
import { AGENT_URL, urlOf, type SdkAgent } from "./support/sdk-agent.js";

const PEER = { application: "peer-application", skill: "ask-workflow-start" };
const CALLER = meshKeyPair();
const AGENT = meshKeyPair();

const apps: App[] = [];
const servers: Server[] = [];
beforeEach(resetPeer);
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function listening(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

/** Any token is the tenant's key: it names no owner. */
@HttpAuthenticator({ schemes: [HttpSecurity.bearer()] })
class TenantKeyAuthenticator {
  authenticate(): HttpAuthResult {
    return HttpAuthResult.authenticated({ tenant: { tenantId: "acme" } });
  }
}

@Application({
  name: PEER.application,
  version: "1.0.0",
  workflows: [PeerWorkflow],
  providers: [SharedTestClock, TenantKeyAuthenticator],
  endpoints: [PeerA2AExpose],
  budgets: TEST_BUDGETS,
  mesh: meshOf("caller-application"),
})
class PeerApplication {}

type Gate = Pick<A2AHttpListenerOptions, "authenticator" | "allowAnonymous">;

/** One question to the served peer; the answer to its first message is `status`, given once the work was done. */
async function asked(status: number, gate: Gate, isSigned: boolean) {
  let origin = "";
  let sends = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const isSend = typeof init?.body === "string" && init.body.includes('"SendMessage"');
    if (isSend) sends += 1;
    const isFirst = isSend && sends === 1;
    const answer = await fetch(urlOf(input).replace(new URL(AGENT_URL).origin, origin), init);
    // answered as from the agent's address: the socket is only how the test reaches it
    const { headers } = answer;
    if (!isFirst) return new Response(answer.body, { status: answer.status, headers });
    await answer.arrayBuffer();
    await until(() => peer.runs.length > 0, "the agent ran the message");
    return new Response("refused", { status });
  };
  const caller = await callerOf({
    agent: { fetcher } as SdkAgent,
    target: PEER,
    mesh: A2AMesh.IfSupported,
    ...(isSigned ? { signing: { own: CALLER, peer: AGENT } } : {}),
  });
  peer.clock = (caller.app as unknown as { resolve(token: typeof Clock): Clock }).resolve(Clock);
  const app = await createTestAppWith(PeerApplication, { processEnv: meshEnvOf(AGENT, CALLER) });
  apps.push(caller.app, app);
  const listener = a2aHttpListener(app, {
    ...{ endpoint: PeerA2AExpose, publicUrl: new URL(AGENT_URL).origin, base: "/a2a" },
    ...gate,
  });
  origin = await listening(createServer(listener));
  await caller.ask("pay invoice 7");
  return { sends, runs: peer.runs.length, errors: caller.errors, replies: caller.replies };
}

const ANONYMOUS: Gate = { allowAnonymous: true };
const TENANT_KEY: Gate = { authenticator: TenantKeyAuthenticator };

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
      const header = signMeshHttp(signer as never, request);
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
