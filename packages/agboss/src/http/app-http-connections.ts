import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { Server as NetServer, type Socket } from "node:net";

/** One connection: the answers it still has to send, and what it had received when the last of them was sent. */
interface Connection {
  readonly unsent: Set<ServerResponse>;
  /** Nothing was asked since: the bytes received by then, the request read to its end. */
  restingAt: number | undefined;
}

/**
 * The connections of a server, closed without cutting an answer (#1617). Node's own `closeIdleConnections` — which its `server.close()` calls
 * too — takes a connection for idle from the listener's `res.end()` on, while the bytes are still in the process: it destroys the
 * socket and the client gets a part of the answer. Here one is idle once its last answer has left the process.
 */
export class Connections {
  private readonly open = new Map<Socket, Connection>();
  private isClosing = false;

  constructor(private readonly server: Server) {
    server.on("connection", (socket: Socket) => {
      this.open.set(socket, { unsent: new Set(), restingAt: undefined });
      socket.once("close", () => {
        this.open.delete(socket);
      });
    });
    // before the listener: it may answer in the same turn
    server.prependListener("request", (req: IncomingMessage, res: ServerResponse) => {
      this.asked(req, res);
    });
  }

  private asked(req: IncomingMessage, res: ServerResponse): void {
    const { socket } = req;
    const connection = this.open.get(socket);
    if (connection === undefined) return;
    connection.unsent.add(res);
    connection.restingAt = undefined;
    res.once("finish", () => {
      connection.unsent.delete(res);
      if (connection.unsent.size > 0 || !req.complete) return;
      connection.restingAt = socket.bytesRead;
      if (this.isClosing) this.closeIdle();
    });
  }

  /** Takes no new connection, and closes each one as it goes idle; resolves when none is left. */
  close(): Promise<void> {
    this.isClosing = true;
    return new Promise((resolve) => {
      // the server's own close would close its "idle" connections, and cut the answers being sent
      NetServer.prototype.close.call(this.server, () => {
        // nothing is left to cut: this ends node's timer over the connections of the server
        this.server.close();
        resolve();
      });
      this.closeIdle();
    });
  }

  /** Closes the connections that rest between two requests. One that is sending a request, or never sent any, is left. */
  private closeIdle(): void {
    for (const [socket, { restingAt }] of this.open)
      if (restingAt === socket.bytesRead) socket.destroy();
  }

  /** Closes every connection with no answer to send: one that never sent a request, or only a part of it, too. */
  closeUnasked(): void {
    for (const [socket, { unsent }] of this.open) if (unsent.size === 0) socket.destroy();
  }

  /** Closes what is left, answers being sent included. */
  cut(): void {
    for (const socket of this.open.keys()) socket.destroy();
  }
}
