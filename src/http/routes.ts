import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SnapshotStore, Log } from '../application/ports.js';
import type { NewGame, RuntimeRegistry } from '../application/registry.js';

const MAX_BODY = 64 * 1024;

export interface HttpDeps {
  registry: RuntimeRegistry;
  snapshots: SnapshotStore;
  internalToken: string;
  log: Log;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const fail = (res: ServerResponse, status: number, code: string, message: string) =>
  send(res, status, { error: { code, message } });

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString();
}

export function parseNewGame(raw: unknown): NewGame | null {
  const g = raw as Partial<NewGame> | null;
  const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 100;
  if (!g || typeof g !== 'object') return null;
  if (!text(g.gameId) || !/^[A-Za-z0-9_-]+$/.test(g.gameId)) return null;
  if (g.source !== 'online' && g.source !== 'friends') return null;
  if (!['blitz', 'classic', 'marathon'].includes(g.format!)) return null;
  if (g.tournament !== 'knockout' && g.tournament !== 'league') return null;
  if (!Array.isArray(g.seats) || g.seats.length < 2 || g.seats.length > 8) return null;
  const valid = g.seats.every(
    (s) =>
      s &&
      text(s.name) &&
      text(s.color) &&
      text(s.emblem) &&
      (s.control === 'cpu' || (s.control === 'human' && text(s.userId))),
  );
  if (!valid) return null;
  return {
    gameId: g.gameId,
    source: g.source,
    roomCode: text(g.roomCode) ? g.roomCode : undefined,
    format: g.format!,
    tournament: g.tournament,
    seats: g.seats.map(({ userId, name, color, emblem, control }) => ({
      userId: userId ?? null,
      name,
      color,
      emblem,
      control,
    })),
  };
}

export function requestHandler(deps: HttpDeps) {
  const token = digest(deps.internalToken);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0]!;
    if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && path === '/readyz') {
      try {
        await deps.snapshots.ping();
        return send(res, 200, { ok: true });
      } catch {
        return fail(res, 503, 'NOT_READY', 'Redis is not reachable.');
      }
    }
    if (path.startsWith('/internal/')) {
      const given = req.headers['x-internal-token'];
      if (typeof given !== 'string' || !timingSafeEqual(digest(given), token)) {
        return fail(res, 401, 'UNAUTHENTICATED', 'Missing or wrong internal token.');
      }
      if (req.method === 'POST' && path === '/internal/games') {
        const body = await readBody(req);
        let parsed: unknown = null;
        try {
          parsed = body === null ? null : JSON.parse(body);
        } catch {
          // reported below
        }
        const game = parseNewGame(parsed);
        if (!game) return fail(res, 400, 'BAD_REQUEST', 'That is not a valid game.');
        await deps.registry.create(game);
        return send(res, 201, { gameId: game.gameId });
      }
      const quit = /^\/internal\/games\/([A-Za-z0-9_-]{1,100})\/quit$/.exec(path);
      if (req.method === 'POST' && quit) {
        const body = await readBody(req);
        let userId: unknown;
        try {
          userId = (JSON.parse(body ?? '') as { userId?: unknown } | null)?.userId;
        } catch {
          // reported below
        }
        if (typeof userId !== 'string') return fail(res, 400, 'BAD_REQUEST', 'userId is required.');
        deps.registry.get(quit[1]!)?.quit(userId);
        return send(res, 200, { ok: true });
      }
      const match = /^\/internal\/games\/([A-Za-z0-9_-]{1,100})$/.exec(path);
      if (req.method === 'GET' && match) return send(res, 200, { status: deps.registry.status(match[1]!) });
    }
    return fail(res, 404, 'NOT_FOUND', 'No such endpoint.');
  }

  return (req: IncomingMessage, res: ServerResponse) => {
    const header = req.headers['x-correlation-id'];
    const correlationId = typeof header === 'string' ? header.slice(0, 100) : randomUUID();
    res.on('finish', () => {
      if (req.url?.startsWith('/internal/')) {
        deps.log.info({ correlationId, method: req.method, url: req.url, status: res.statusCode }, 'request');
      }
    });
    handle(req, res).catch((err) => {
      deps.log.error({ err, correlationId }, 'request failed');
      if (!res.headersSent) fail(res, 500, 'INTERNAL', 'Something went wrong. Try again.');
    });
  };
}
