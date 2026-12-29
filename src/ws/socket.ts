import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { Connection, Log, ServerMessage } from '../application/ports.js';
import type { RuntimeRegistry } from '../application/registry.js';
import type { GameRuntime } from '../application/runtime.js';
import { parseCommand } from '../domain/commands.js';
import { TokenBucket } from '../domain/rate.js';
import { verifyTicket } from '../domain/ticket.js';

export const MAX_MESSAGE_BYTES = 4 * 1024;
export const MESSAGES_PER_SECOND = 20;
export const MAX_BUFFERED_BYTES = 1024 * 1024;
const DROPPED_BEFORE_CLOSE = 200;
const HEARTBEAT_MS = 20_000;
const EMOTES = new Set(['gg', 'wow', 'sweat', 'laugh', 'fire', 'clap']);

export interface SocketDeps {
  registry: RuntimeRegistry;
  ticketSecret: string;
  log: Log;
  now: () => number;
  heartbeatMs?: number;
}

/** Sends one message, cutting off a client too slow to keep up rather than buffering for it. */
export function deliver(
  ws: Pick<WebSocket, 'readyState' | 'bufferedAmount' | 'send' | 'terminate'>,
  message: ServerMessage,
): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > MAX_BUFFERED_BYTES) ws.terminate();
  else ws.send(JSON.stringify(message));
}

function connectionFor(ws: WebSocket, seat: number): Connection {
  return {
    seat,
    send: (message) => deliver(ws, message),
    close: (reason) => {
      deliver(ws, { t: 'bye', reason });
      ws.close(1000, reason);
    },
  };
}

export function attachSockets(server: Server, deps: SocketDeps) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const alive = new WeakSet<WebSocket>();

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/game/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => accept(ws, url.searchParams.get('ticket') ?? ''));
  });

  function refuse(ws: WebSocket, code: number, reason: string): void {
    deliver(ws, { t: 'bye', reason });
    ws.close(code, reason);
  }

  function accept(ws: WebSocket, ticket: string): void {
    // without a listener a protocol error (oversized frame, bad UTF-8) would crash the process
    ws.on('error', (err) => deps.log.info({ err: err.message }, 'socket error'));

    const claims = verifyTicket(ticket, deps.ticketSecret, deps.now());
    if (!claims) return refuse(ws, 4401, 'unauthorized');
    const game = deps.registry.get(claims.gameId);
    if (!game || game.status() === 'gone') return refuse(ws, 4404, 'gone');
    if (game.userAt(claims.seat) !== claims.userId) return refuse(ws, 4401, 'unauthorized');

    let replaced = false;
    const plain = connectionFor(ws, claims.seat);
    const connection: Connection = {
      ...plain,
      close: (reason) => {
        replaced = true;
        plain.close(reason);
      },
    };
    const bucket = new TokenBucket(MESSAGES_PER_SECOND, deps.now());
    let dropped = 0;

    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    ws.on('message', (data) => {
      if (replaced) return;
      if (!bucket.take(deps.now())) {
        dropped += 1;
        if (dropped === 1) reject(connection, 0, 'RATE_LIMITED', 'Slow down a little.');
        if (dropped > DROPPED_BEFORE_CLOSE) ws.close(1008, 'rate limit');
        return;
      }
      try {
        handle(game, connection, data);
      } catch (err) {
        deps.log.error({ err, gameId: game.gameId }, 'could not handle message');
      }
    });
    ws.on('close', () => game.detach(connection));
    game.attach(connection);
  }

  function reject(connection: Connection, id: number, code: string, message: string): void {
    connection.send({ t: 'reject', id, code, message });
  }

  function handle(game: GameRuntime, connection: Connection, data: RawData): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(data.toString()) as Record<string, unknown>;
    } catch {
      return reject(connection, 0, 'BAD_MESSAGE', 'That message was not JSON.');
    }
    switch (message?.t) {
      case 'ping':
        if (typeof message.ts === 'number') connection.send({ t: 'pong', ts: message.ts, now: deps.now() });
        return;
      case 'emote':
        if (typeof message.key === 'string' && EMOTES.has(message.key)) game.emote(connection.seat, message.key);
        return;
      case 'cmd': {
        const id = typeof message.id === 'number' && Number.isFinite(message.id) ? message.id : 0;
        const command = parseCommand(message.cmd, connection.seat);
        if (!command) return reject(connection, id, 'BAD_COMMAND', 'That move is not allowed.');
        game.dispatch(command, (error) => reject(connection, id, error.code, error.message));
        return;
      }
      default:
        return reject(connection, 0, 'BAD_MESSAGE', 'Unknown message.');
    }
  }

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.has(ws)) {
        ws.terminate();
        continue;
      }
      alive.delete(ws);
      ws.ping();
    }
  }, deps.heartbeatMs ?? HEARTBEAT_MS);

  return {
    close(): void {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.close(1001, 'restart');
      wss.close();
      // give the close frames a moment, then drop whoever has not answered
      setTimeout(() => {
        for (const ws of wss.clients) ws.terminate();
      }, 500).unref();
    },
  };
}
