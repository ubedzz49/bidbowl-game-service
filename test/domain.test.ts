import { describe, expect, it } from 'vitest';
import type { GameState } from '@bidbowl/engine';
import { parseRulesMs } from '../src/config.js';
import { parseCommand } from '../src/domain/commands.js';
import { TokenBucket } from '../src/domain/rate.js';
import { resultEvent, shiftDeadlines, type Snapshot } from '../src/domain/snapshot.js';
import { verifyTicket } from '../src/domain/ticket.js';
import { sign } from './fakes.js';

const claims = { gameId: 'g', seat: 1, userId: 'u', exp: 2_000 };

describe('tickets', () => {
  it('accepts a good ticket and nothing else', () => {
    const good = sign(claims, 's');
    expect(verifyTicket(good, 's', 1_000)).toEqual(claims);
    expect(verifyTicket(good, 'other', 1_000)).toBeNull();
    expect(verifyTicket(good, 's', 2_000)).toBeNull();
    const [, mac] = good.split('.');
    const forged = Buffer.from(JSON.stringify({ ...claims, seat: 0 })).toString('base64url');
    for (const bad of [`${forged}.${mac}`, '', 'a.b', `${good}.x`, good.slice(0, -1), sign({ gameId: 'g' }, 's')]) {
      expect(verifyTicket(bad, 's', 1_000)).toBeNull();
    }
  });
});

describe('commands', () => {
  it('overwrites the seat and drops timing and unknown fields', () => {
    const raw = { type: 'BAT_CHOICE', matchId: 'r0m1', seat: 5, intent: 'slog', timing: 1, extra: true };
    expect(parseCommand(raw, 2)).toEqual({ type: 'BAT_CHOICE', matchId: 'r0m1', seat: 2, intent: 'slog' });
    expect(parseCommand({ type: 'PASS', seat: 0 }, 3)).toEqual({ type: 'PASS', seat: 3 });
  });

  it('refuses server commands, bad shapes and odd match ids', () => {
    for (const raw of [
      { type: 'TICK' },
      { type: 'SET_AWAY', seat: 0, away: true },
      { type: 'AUTO_AUCTION' },
      { type: 'SIM_MATCH', matchId: 'r0m0' },
      { type: 'CONTINUE', matchId: 'r0m0' },
      { type: 'BID', amount: '100' },
      { type: 'BOWL_CHOICE', matchId: '__proto__', delivery: 'good' },
      { type: 'BOWL_CHOICE', matchId: 'r0m0', delivery: 'beamer' },
      { type: 'SET_LINEUP', matchId: 'r0m0', order: [1, 'x'] },
      null,
      [],
      'PASS',
    ]) {
      expect(parseCommand(raw, 0)).toBeNull();
    }
  });
});

it('limits to 20 messages a second', () => {
  const bucket = new TokenBucket(20, 0);
  expect(Array.from({ length: 25 }, () => bucket.take(0)).filter(Boolean)).toHaveLength(20);
  expect(bucket.take(1_000)).toBe(true);
});

it('ranks seats from the awards and counts wins and losses from fixtures', () => {
  const state = {
    teams: [0, 1, 2].map((seat) => ({ seat, name: `T${seat}`, color: 'c', emblem: 'e' })),
    fixtures: [
      { status: 'done', home: 0, away: 1, winner: 1 },
      { status: 'done', home: 1, away: 2, winner: 1 },
      { status: 'waiting', home: 0, away: 2, winner: null },
    ],
    awards: { ranking: [1, 2, 0] },
  } as unknown as GameState;
  const snapshot = { gameId: 'g', source: 'friends', format: 'blitz', userIds: ['a', 'b', null], state } as Snapshot;
  const event = resultEvent(snapshot, { type: 'game.finished', at: 5, published: false });
  expect(event.seats.map((s) => [s.userId, s.rank, s.wins, s.losses])).toEqual([
    ['a', 3, 0, 1],
    ['b', 1, 2, 0],
    [null, 2, 0, 1],
  ]);
});

it('shifts every deadline, leaving cpu price limits alone', () => {
  const state = {
    auction: { lot: { endsAt: 10 } },
    phaseDeadline: null,
    matches: { r0m0: { deadline: 20 } },
    cpuPlans: { 'auction:1': { at: 30, max: 500 } },
  } as unknown as GameState;
  expect(shiftDeadlines(state, 100)).toMatchObject({
    auction: { lot: { endsAt: 110 } },
    phaseDeadline: null,
    matches: { r0m0: { deadline: 120 } },
    cpuPlans: { 'auction:1': { at: 130, max: 500 } },
  });
});

it('reads timing overrides and refuses bad ones', () => {
  expect(parseRulesMs('{"ball":5}')).toEqual({ ball: 5 });
  expect(parseRulesMs(undefined)).toEqual({});
  expect(() => parseRulesMs('{"bal":5}')).toThrow();
  expect(() => parseRulesMs('{"ball":-1}')).toThrow();
});
