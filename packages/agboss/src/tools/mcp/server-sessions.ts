import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { propagatedTenantOf } from "../../mesh/outbound-http.js";
import type { McpListedTool } from "./facade.js";
import { McpSession, type AsStarted, type McpLink } from "./session.js";
import { McpSessionLost } from "./session-lost.js";
import { SessionPool } from "./session-pool.js";

/** How the sessions of one server are opened. */
export interface SessionOpening {
  readonly atStart: AsStarted;
  /** Opens one: the application's own, or — `tenantId` — one whose every request is signed for that tenant. */
  readonly open: (closing: AbortSignal, tenantId?: string) => Promise<McpLink>;
  /** The application a request over HTTP is signed for; none: its requests are not signed. */
  readonly signedFor: string | undefined;
  /** Hears of the tools of each session of the application's own. */
  readonly listed: (tools: readonly McpListedTool[]) => void;
}

/**
 * `work` in the server's session (#1609). A session the server dropped is opened again for the next call; this one is made
 * again, once, only where a repeat is allowed (`McpSessionLost.mayRepeat`). When no new session opens, the call failed as it did.
 */
async function inSession<T>(
  session: McpSession,
  link: McpLink,
  signal: AbortSignal,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  try {
    return await session.within(link, signal, work);
  } catch (error) {
    if (!(error instanceof McpSessionLost) || !error.mayRepeat) throw error;
    // still open: the 404 was about this caller, whom a new session of the application serves no better
    if (session.isCurrent(link)) throw error;
    const next = await session.link(signal).catch(() => {
      throw error;
    });
    return session.within(next, signal, work);
  }
}

/**
 * The sessions with one MCP server: the application's own, open from its start, and one per tenant for a peer that knows its
 * callers by the tenant this application signs (`propagateTenant`), for whom a session is its opener's alone (#1609). Only the peer's
 * own settings say whether it does, so it is asked by the calls: they go in the application's session until one is refused there
 * while its opener is not, and is taken in a session of its tenant. A peer that does not would count them all as one caller's.
 */
export class ServerSessions {
  readonly #own: McpSession;
  readonly #byTenant: SessionPool<McpSession>;
  /** The server took a call in a tenant's session that it refused in the application's: later calls go there at once. */
  #isTenantTied = false;

  constructor(private readonly opening: SessionOpening) {
    const { atStart, open, listed } = opening;
    this.#own = new McpSession(atStart, open, ({ tools }) => {
      listed(tools);
    });
    this.#byTenant = new SessionPool(
      (tenantId) =>
        new McpSession(
          atStart,
          (closing) => open(closing, tenantId),
          () => undefined,
        ),
    );
  }

  /** Opens the application's own session: a server that cannot be reached, or breaks its contract, stops the start. */
  async start(): Promise<void> {
    await this.#own.link();
  }

  /** `work` with the session a call of the running execution goes to first. */
  using<T>(signal: AbortSignal, work: (session: McpSession) => Promise<T>): Promise<T> {
    const tenantId = this.#isTenantTied ? this.#tenantId() : undefined;
    return tenantId === undefined ? work(this.#own) : this.#byTenant.using(tenantId, signal, work);
  }

  /**
   * `work` in `link` of `session`; a call the server refused only for its tenant, which it did not run, is made in that tenant's
   * session.
   */
  async within<T>(
    session: McpSession,
    link: McpLink,
    signal: AbortSignal,
    work: (client: Client) => Promise<T>,
  ): Promise<T> {
    try {
      return await inSession(session, link, signal, work);
    } catch (error) {
      const tenantId = this.#tenantId();
      if (session !== this.#own || tenantId === undefined) throw error;
      if (!(error instanceof McpSessionLost) || !error.isAnothers || !error.mayRepeat) throw error;
      return this.#byTenant.using(tenantId, signal, async (theirs) => {
        const opened = await theirs.link(signal).catch(() => {
          throw error;
        });
        const result = await inSession(theirs, opened, signal, work);
        this.#isTenantTied = true;
        return result;
      });
    }
  }

  #tenantId(): string | undefined {
    return propagatedTenantOf(this.opening.signedFor);
  }

  async close(): Promise<void> {
    await Promise.all([this.#own.close(), this.#byTenant.close()]);
  }
}
