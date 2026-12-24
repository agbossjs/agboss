/** #1619: an AGBoss application on a real socket, and one question to it whose first answer is lost: how often it went out, how often it ran. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach } from "vitest";
import { a2aHttpListener, type A2AHttpListenerOptions } from "../../../../src/a2a/a2a-http.js";
import { A2AMesh } from "../../../../src/a2a/index.js";
import type { App } from "../../../../src/app/types.js";
import {
  Application,
  Clock,
  HttpAuthenticator,
  HttpAuthResult,
  HttpSecurity,
} from "../../../../src/index.js";
import { createTestAppWith } from "../../../../src/testing/create-app-with.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { until } from "../../../helpers/until.js";
import { meshEnvOf, meshKeyPair, meshOf } from "../../fixtures/mesh-keys.js";
import {
  peer,
  PeerA2AExpose,
  PeerWorkflow,
  resetPeer,
  SharedTestClock,
} from "../../mesh/fixtures/peer/peer.application.js";
import { callerOf, type CallerParts, type CallerSpec } from "../fixtures/caller.js";
import { AGENT_URL, urlOf, type SdkAgent } from "./sdk-agent.js";

const PEER = { application: "peer-application", skill: "ask-workflow-start" };
export const CALLER = meshKeyPair();
const AGENT = meshKeyPair();

const apps: App[] = [];
const servers: Server[] = [];
/** Resets the peer before each test, and closes what `asked` opened after it. */
export function askedPeerPerTest(): void {
  beforeEach(resetPeer);
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });
}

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

export type Gate = Pick<A2AHttpListenerOptions, "authenticator" | "allowAnonymous">;

type Caller = Pick<CallerSpec, "credential" | "calling"> & {
  /** Told of the caller's application before it asks. */
  readonly onStarted?: (app: App) => void;
};

/** What went out and what ran: the messages sent, the credential of each, the peer's runs, what the tool got. */
interface Asked extends Pick<CallerParts, "errors" | "replies"> {
  readonly sends: number;
  readonly credentials: readonly (string | null)[];
  readonly runs: number;
}

/** One question to the served peer; the answer to its first message is `status`, given once the work was done. */
export async function asked(
  status: number,
  gate: Gate,
  isSigned: boolean,
  own: Caller = {},
): Promise<Asked> {
  let origin = "";
  let sends = 0;
  const credentials: (string | null)[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const isSend = typeof init?.body === "string" && init.body.includes('"SendMessage"');
    if (isSend) {
      sends += 1;
      credentials.push(new Headers(init.headers).get("authorization"));
    }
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
    isTextReply: true,
    ...(isSigned ? { signing: { own: CALLER, peer: AGENT } } : {}),
    ...own,
  });
  if (own.credential !== undefined) own.credential.value = "k2";
  own.onStarted?.(caller.app);
  peer.clock = caller.app.resolve(Clock);
  const app = await createTestAppWith(PeerApplication, { processEnv: meshEnvOf(AGENT, CALLER) });
  apps.push(caller.app, app);
  const listener = a2aHttpListener(app, {
    ...{ endpoint: PeerA2AExpose, publicUrl: new URL(AGENT_URL).origin, base: "/a2a" },
    ...gate,
  });
  origin = await listening(createServer(listener));
  await caller.ask("pay invoice 7");
  const { errors, replies } = caller;
  return { sends, credentials, runs: peer.runs.length, errors, replies };
}

export const ANONYMOUS: Gate = { allowAnonymous: true };
export const TENANT_KEY: Gate = { authenticator: TenantKeyAuthenticator };
