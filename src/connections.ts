import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server, Socket } from 'node:net';

/**
 * Tracks open sockets and how many requests each is serving, so busy keep-alive
 * connections close once their response is done.
 */
export class ConnectionTracker {
  private readonly active = new Map<Socket, number>();
  private draining = false;

  constructor(readonly server: Server) {
    server.on('connection', (socket: Socket) => this.track(socket));
    server.on('secureConnection', (socket: Socket) => this.track(socket));
    server.on('request', (req: IncomingMessage, res: ServerResponse) =>
      this.onRequest(req, res),
    );
  }

  private track(socket: Socket) {
    if (this.active.has(socket)) return;
    this.active.set(socket, 0);
    socket.once('close', () => this.active.delete(socket));
  }

  private onRequest(req: IncomingMessage, res: ServerResponse) {
    const { socket } = req;
    this.track(socket);
    this.active.set(socket, (this.active.get(socket) ?? 0) + 1);
    // requests that start while draining get their connection closed after the response
    if (this.draining && !res.headersSent) res.setHeader('connection', 'close');
    res.once('finish', () => {
      const left = (this.active.get(socket) ?? 1) - 1;
      this.active.set(socket, left);
      if (this.draining && left === 0) socket.destroySoon();
    });
  }

  get size() {
    return this.active.size;
  }

  /**
   * Stops accepting connections and resolves once the server has closed. `server.close()`
   * closes idle keep-alive connections itself; busy ones close after their response.
   */
  drain(): Promise<void> {
    this.draining = true;
    const closed = new Promise<void>((resolve) => {
      if (!this.server.listening) return resolve();
      this.server.close(() => resolve());
    });
    return closed;
  }

  /** Destroys every remaining connection. */
  destroyAll() {
    for (const socket of this.active.keys()) socket.destroy();
    (this.server as { closeAllConnections?: () => void }).closeAllConnections?.();
  }
}
