import { PLAYERS, TEAM_COLORS, TEAM_EMBLEMS } from '@bidbowl/engine';
import { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { DEFAULT_TIMINGS } from '../src/application/runtime.js';
import { parseRulesMs } from '../src/config.js';
import type { ResultEvent } from '../src/domain/snapshot.js';
import { systemClock } from '../src/infra/clock.js';
import { engineAdapter } from '../src/infra/engine.js';
import { EVENT_STREAM, RedisSnapshotStore, redisPublisher } from '../src/infra/redis.js';
import { startServer } from '../src/server.js';
import { Client } from './client.js';
import { MemoryPublisher, MemorySnapshots, sign } from './fakes.js';

const RULES_MS = JSON.stringify({
  lotOpen: 200, lotBid: 150, lotResult: 10, lineup: 600, toss: 300, pick: 300,
  ball: 300, ballAnim: 5, overBreak: 5, inningsBreak: 5, matchResult: 5,
});
const url = process.env.TEST_REDIS_URL;
if (!url) console.warn('TEST_REDIS_URL is not set: the end to end game runs without real Redis');

async function play(wire: { snapshots: MemorySnapshots | RedisSnapshotStore; publisher: ReturnType<typeof redisPublisher> }) {
  const log = { info() {}, warn() {}, error: (o: object, msg: string) => console.error(msg, o) };
  const server = await startServer(
    {
      engine: engineAdapter(parseRulesMs(RULES_MS)),
      ...wire,
      clock: systemClock,
      log,
      timings: { ...DEFAULT_TIMINGS, awayMs: 150, saveDebounceMs: 50 },
      ticketSecret: 'secret',
      internalToken: 'internal',
    },
    0,
  );
  const gameId = `e2e-${Date.now()}`;
  const seats = [0, 1, 2, 3].map((i) => ({
    userId: `u${i}`,
    name: `Team ${i + 1}`,
    color: TEAM_COLORS[i],
    emblem: TEAM_EMBLEMS[i],
    control: 'human',
  }));
  const created = await fetch(`http://127.0.0.1:${server.port}/internal/games`, {
    method: 'POST',
    headers: { 'x-internal-token': 'internal' },
    body: JSON.stringify({ gameId, source: 'online', format: 'blitz', tournament: 'knockout', seats }),
  });
  expect(created.status).toBe(201);

  const wsUrl = (seat: number) =>
    `ws://127.0.0.1:${server.port}/game/ws?ticket=${sign({ gameId, seat, userId: `u${seat}`, exp: Date.now() + 60_000 }, 'secret')}`;

  let updates = 0;
  let bids = 0;
  let wentAway = false;
  let cameBack = false;
  let dropped = false;
  const clients: Client[] = [0, 1, 2, 3].map(
    (seat) =>
      new Client(wsUrl(seat), { seat }, (m) => {
        if (seat !== 0 || m.t !== 'update') return;
        updates++;
        for (const e of m.events) {
          if (e.type === 'BID_PLACED') bids++;
          if (e.type !== 'SEAT_AWAY' || e.seat !== 1) continue;
          if (e.away) wentAway = true;
          else cameBack = true;
        }
        if (updates === 20 && !dropped) {
          dropped = true;
          clients[1]!.drop();
          setTimeout(() => void clients[1]!.connect(), 600);
        }
      }),
  );
  await Promise.all(clients.map((c) => c.connect()));

  const junk = [
    'not json',
    '{"t":"cmd"}',
    '{"t":"cmd","id":1,"cmd":{"type":"SET_AWAY","seat":0,"away":true}}',
    '{"t":"cmd","id":2,"cmd":{"type":"BID","amount":-5}}',
    '{"t":"cmd","id":3,"cmd":{"type":"BOWL_CHOICE","matchId":"constructor","delivery":"good"}}',
    '{"t":"cmd","id":4,"cmd":{"type":"SET_LINEUP","matchId":"r0m0","order":[999999,-1]}}',
    '{"t":"emote","key":"nope"}',
  ];
  let j = 0;
  const pest = setInterval(() => clients[3]!.send(junk[j++ % junk.length]), 100);

  try {
    await expect.poll(() => clients[0]!.view?.phase, { timeout: 55_000, interval: 50 }).toBe('finished');
    await expect.poll(() => clients.every((c) => c.view?.phase === 'finished'), { timeout: 3_000 }).toBe(true);
    expect(server.registry.status(gameId)).toBe('finished');
    expect(dropped && wentAway && cameBack).toBe(true);
    expect(bids).toBeGreaterThan(0);
    expect(clients[1]!.view!.teams[1]!.away).toBe(false);
    expect(clients[3]!.closeCode).toBeNull();
    return { gameId, view: clients[0]!.view! };
  } finally {
    clearInterval(pest);
    for (const c of clients) c.drop();
    await server.close();
  }
}

function check(event: ResultEvent, view: { awards: { ranking: number[] } | null }) {
  expect(event).toMatchObject({ type: 'game.finished', source: 'online', format: 'blitz' });
  expect(event.seats.map((s) => s.rank).sort()).toEqual([1, 2, 3, 4]);
  expect(event.seats.find((s) => s.rank === 1)!.seat).toBe(view.awards!.ranking[0]);
  expect(event.seats.reduce((n, s) => n + s.wins, 0)).toBe(3);
  expect(event.seats.reduce((n, s) => n + s.losses, 0)).toBe(3);
}

describe('end to end', () => {
  it('four socket clients play a whole blitz knockout', { timeout: 60_000 }, async () => {
    expect(PLAYERS.length).toBeGreaterThan(0);
    const publisher = new MemoryPublisher();
    const { view } = await play({ snapshots: new MemorySnapshots(), publisher });
    expect(publisher.events).toHaveLength(1);
    check(publisher.events[0]!, view);
  });

  it.skipIf(!url)('does the same through real Redis, leaving a snapshot and one event', { timeout: 60_000 }, async () => {
    const redis = new Redis(url!);
    await redis.flushdb();
    const snapshots = new RedisSnapshotStore(redis);
    try {
      const { gameId, view } = await play({ snapshots, publisher: redisPublisher(redis) });
      const entries = await redis.xrange(EVENT_STREAM, '-', '+');
      expect(entries).toHaveLength(1);
      check(JSON.parse(entries[0]![1][1]!) as ResultEvent, view);
      expect((await snapshots.load(gameId))!.end).toMatchObject({ type: 'game.finished', published: true });
      expect((await snapshots.list()).map((s) => s.gameId)).toEqual([gameId]);
      expect(await redis.ttl(`bidbowl:game:${gameId}`)).toBeGreaterThan(7_000);
    } finally {
      await redis.quit();
    }
  });
});
