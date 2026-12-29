import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpError } from "../../core/error-families/remote-errors.js";
import { outsideStepLocals } from "../../core/step-local.js";
import { untilAborted } from "../../models/calls/per-attempt.js";
import type { ArgumentsCheck } from "./arguments-check.js";
import type { McpListedTool } from "./facade.js";
import { endSession, SessionState, sessionStateOf } from "./open-client.js";
import { McpSessionLost } from "./session-lost.js";

/**
 * The session of one MCP server over time (#1609): a server that restarts or lets a session idle out answers 404 to a request
 * that carries the session's id, and never knows that session again. The next call then opens a new one. A session serves
 * many callers of the application, so it is opened, asked after and ended as the application was when it started.
 */

/** One session: its client, and the tools the server listed when it opened. */
export interface McpLink {
  readonly client: Client;
  readonly tools: readonly McpListedTool[];
  readonly check: ArgumentsCheck;
}

/** Runs `work` in the async context the application connected its servers in. */
export type AsStarted = <T>(work: () => T) => T;

/** The current session of a server, opened again once it is lost. */
export class McpSession {
  #current: McpLink | undefined;
  #opening: Promise<McpLink> | undefined;
  /** The question whether the current session is still open, while it is asked. */
  #asking: Promise<SessionState> | undefined;
  /** Aborted by `close()`: a session still opening is given up. */
  readonly #closing = new AbortController();
  /** Every session not closed yet, with its calls at work: a lost one is closed once they end. */
  readonly #calls = new Map<McpLink, number>();

  /** `open` connects to the server and checks its contract, until its signal aborts; `opened` hears of each session that is used from then on. */
  constructor(
    private readonly atStart: AsStarted,
    private readonly open: (closing: AbortSignal) => Promise<McpLink>,
    private readonly opened: (link: McpLink) => void,
  ) {}

  /** The session calls go to; a lost one is opened again, once for all the calls that wait for it. */
  async link(signal?: AbortSignal): Promise<McpLink> {
    if (this.#current !== undefined) return this.#current;
    if (this.#opening === undefined) {
      const opening = this.#asOpener(() => this.#connected());
      this.#opening = opening;
      const settled = (): void => {
        this.#opening = undefined;
      };
      opening.then(settled, settled);
    }
    return signal === undefined ? this.#opening : untilAborted(this.#opening, signal);
  }

  /** Whether calls still go to `link`. */
  isCurrent(link: McpLink): boolean {
    return this.#current === link;
  }

  /** `work` in the session `link`: a 404 it meets loses the session for the calls after it, once its opener gets one too. */
  async within<T>(
    link: McpLink,
    signal: AbortSignal,
    work: (client: Client) => Promise<T>,
  ): Promise<T> {
    this.#calls.set(link, this.#callsOf(link) + 1);
    try {
      return await work(link.client);
    } catch (error) {
      if (!(error instanceof McpSessionLost)) throw error;
      const state = await untilAborted(this.#asked(link), signal);
      throw state === SessionState.Open ? error.asAnothers() : error;
    } finally {
      this.#calls.set(link, this.#callsOf(link) - 1);
      this.#endUnused(link);
    }
  }

  close(): Promise<void> {
    return this.#shut((client) => client.close());
  }

  /** Closes a session no call works in, on the server too. */
  end(): Promise<void> {
    return this.#shut((client) => this.#asOpener(() => endSession(client)));
  }

  async #shut(endOne: (client: Client) => Promise<void>): Promise<void> {
    this.#closing.abort();
    this.#current = undefined;
    await Promise.all([...this.#calls.keys()].map((link) => endOne(link.client)));
    this.#calls.clear();
    // its client is closed by the time it settles
    await this.#opening?.catch(() => undefined);
  }

  /**
   * Outlives the step and the caller whose call needs it: a handshake, a question or an end is no request of that call, and
   * carries the application's own identity, which the session belongs to.
   */
  #asOpener<T>(work: () => T): T {
    return this.atStart(() => outsideStepLocals(work));
  }

  async #connected(): Promise<McpLink> {
    if (this.#hasClosed()) throw new McpError.Unavailable({ isNotExecuted: true });
    const link = await this.open(this.#closing.signal);
    if (this.#hasClosed()) {
      await endSession(link.client);
      throw new McpError.Unavailable({ isNotExecuted: true });
    }
    this.#calls.set(link, 0);
    this.#current = link;
    this.opened(link);
    return link;
  }

  /**
   * Settles once it is known whether the server still holds `link`, and gives the session up only when it does not: a server
   * answers 404 also to a caller whose identity is not the session's, and the session goes on serving the others. Asked once for
   * all the calls that met a 404 together; never rejects.
   */
  #asked(link: McpLink): Promise<SessionState> {
    if (!this.isCurrent(link)) return Promise.resolve(SessionState.Gone);
    this.#asking ??= this.#asOpener(async () => {
      const state = await sessionStateOf(link.client);
      this.#asking = undefined;
      if (state === SessionState.Gone && this.isCurrent(link)) {
        this.#current = undefined;
        this.#endUnused(link);
      }
      return state;
    });
    return this.#asking;
  }

  /** Read anew each time: `close()` may come while a session opens. */
  #hasClosed(): boolean {
    return this.#closing.signal.aborted;
  }

  #callsOf(link: McpLink): number {
    return this.#calls.get(link) ?? 0;
  }

  /** Ends a session given up once no call works in it; `close()` ends the others itself. */
  #endUnused(link: McpLink): void {
    if (this.isCurrent(link) || this.#hasClosed() || this.#callsOf(link) > 0) return;
    if (this.#calls.delete(link))
      void this.#asOpener(() => endSession(link.client, this.#closing.signal));
  }
}
