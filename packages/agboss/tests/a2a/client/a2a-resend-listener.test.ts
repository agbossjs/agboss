/**
 * #1619: a message goes out a second time only to an agent that runs it once. The agents listen on a real socket and count what
 * they run. An AGBoss listener keeps a message under its caller's owner: `mesh:<name>` for a signed caller, whatever its
 * credential and its key; a new owner for each message of a caller that names none, so a repeat finds nothing there. And a card's
 * address with a query or a fragment in it never makes a message look like a read.
 */
import { createPublicKey } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Message } from "@a2a-js/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { a2aHttpListener, type A2AHttpListenerOptions } from "../../../src/a2a/a2a-http.js";
import { resolvedAgentOf } from "../../../src/a2a/client/a2a-agent-config.js";
import { A2APeerKind } from "../../../src/a2a/client/a2a-card.js";
import { cardCacheOf } from "../../../src/a2a/client/a2a-client-cache.js";
import { HOW_TO_TRUST } from "../../../src/a2a/client/a2a-reconcile.js";
import { watchedSend } from "../../../src/a2a/client/a2a-wire-errors.js";
import { A2AMesh } from "../../../src/a2a/index.js";
import type { App } from "../../../src/app/types.js";
import { OutboundCallError } from "../../../src/core/error-families/effect-errors.js";
import { bearer } from "../../../src/environments/define-env.js";
import { secret } from "../../../src/environments/secret.js";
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
import { rotating, TestStore } from "../../environments/support/rotating.js";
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
    await until(() => peer.runs.length > 0);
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

/** An agent over HTTP+JSON that is no AGBoss application, whose card gives `suffix` with its address; it works, then refuses `k1`. */
async function foreignAgent(suffix: string) {
  const ran: string[] = [];
  let origin = "";
  const server = createServer((req, res) => {
    const isAccepted = req.headers.authorization === "Bearer k2";
    if (req.method !== "GET") ran.push(`${req.method ?? ""} ${req.url ?? ""}`);
    const card = {
      ...{ name: "foreign", description: "d", version: "1.0.0", capabilities: {} },
      supportedInterfaces: [
        { url: `${origin}/a2a${suffix}`, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" },
      ],
      ...{ defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [] },
    };
    req.resume();
    req.on("end", () => {
      if (req.method === "GET") res.setHeader("content-type", "application/json");
      else if (!isAccepted) res.statusCode = 401;
      res.end(req.method === "GET" ? JSON.stringify(card) : "denied");
    });
  });
  origin = await listening(server);
  return { ran, url: `${origin}/a2a` };
}

describe("#1619: a message over HTTP+JSON to an agent that is not declared", () => {
  it.each([
    ["a plain address", ""],
    ["a query in the card's address", "?api-version=1"],
    ["a fragment in the card's address", "#v1"],
    ["a card's address that reads as a cancel", "/tasks/1:cancel?next="],
  ])("%s: run once after a 401", async (_name, suffix) => {
    const agent = await foreignAgent(suffix);
    const key = secret("A2A_RESEND_KEY");
    const store = new TestStore("k1");
    const { env, clock, manager } = await rotating([[key, store]]);
    const declared = {
      url: agent.url,
      allowedOrigins: [],
      headers: { authorization: bearer(key) },
    };
    const cards = cardCacheOf({
      agent: "foreign",
      contract: undefined,
      resolved: resolvedAgentOf("foreign", declared, env),
      options: {},
      dynamicHeaders: () => Promise.resolve({}),
    });
    const { client } = await cards.wireOf(clock, undefined);
    store.value = "k2";
    const { signal } = new AbortController();
    const message = Message.fromJSON({
      messageId: "m-1",
      role: "ROLE_USER",
      parts: [{ text: "pay" }],
    });
    const request = { tenant: "", message, configuration: undefined, metadata: undefined };

    const sent = watchedSend(
      { agent: "foreign", peer: { kind: A2APeerKind.Foreign }, signal },
      () => client.sendMessage(request),
    );

    await expect(sent).rejects.toMatchObject({ httpStatus: 401 });
    expect(agent.ran).toHaveLength(1);
    await manager.close();
  });
});
