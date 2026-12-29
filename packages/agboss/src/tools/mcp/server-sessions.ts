import { propagatedTenantOf } from "../../mesh/outbound-http.js";
import type { McpListedTool } from "./facade.js";
import { McpSession, type AsStarted, type McpLink } from "./session.js";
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
 * The sessions with one MCP server: the application's own, open from its start, and one per tenant for a peer that trusts the
 * tenants this application signs (`propagateTenant`). To such a peer a tenant is another caller, and a session is its opener's
 * alone (#1609).
 */
export class ServerSessions {
  readonly #own: McpSession;
  readonly #byTenant: SessionPool<McpSession>;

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

  /** `work` in the session of whom the running execution calls for. */
  using<T>(signal: AbortSignal, work: (session: McpSession) => Promise<T>): Promise<T> {
    const tenantId = propagatedTenantOf(this.opening.signedFor);
    return tenantId === undefined ? work(this.#own) : this.#byTenant.using(tenantId, signal, work);
  }

  async close(): Promise<void> {
    await Promise.all([this.#own.close(), this.#byTenant.close()]);
  }
}
