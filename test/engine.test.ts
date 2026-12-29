import { describe, expect, it } from 'vitest';
import type { GameState } from '@bidbowl/engine';
import { engineAdapter } from '../src/infra/engine.js';

const engine = engineAdapter();
const create = (seed: number) =>
  engine.createGame({
    seed,
    format: 'blitz',
    tournament: 'knockout',
    now: 0,
    seats: ['A', 'B', 'C', 'D'].map((n) => ({ name: `Team ${n}`, color: '#000000', emblem: 'star', control: 'cpu' as const })),
  });

function play(state: GameState, steps: number): GameState {
  let s = state;
  let now = 0;
  for (let i = 0; i < steps && s.phase !== 'finished'; i++) {
    now = Math.max(now, engine.nextWakeAt(s) ?? now);
    s = engine.step(s, { type: 'TICK' }, now).state;
  }
  return s;
}

describe('engine adapter', () => {
  it('cannot be predicted from the seed or the visible state', () => {
    const [a, b] = [create(7), create(7)];
    expect(a.auction.queue).not.toEqual(b.auction.queue);
    const same = create(7);
    const runs = Array.from({ length: 5 }, () => JSON.stringify(play(same, 400).auction.log));
    expect(new Set(runs).size).toBeGreaterThan(1);
  });

  it('returns the same state when a step changes nothing', () => {
    const s = create(1);
    expect(engine.step(s, { type: 'TICK' }, 0).state).toBe(s);
  });

  it('drops the ball by ball history of finished innings from views', () => {
    const end = play(create(3), 100_000);
    expect(end.phase).toBe('finished');
    const view = engine.viewFor(end, 0);
    const innings = Object.values(view.matches).flatMap((m) => m.innings);
    expect(innings.length).toBeGreaterThan(0);
    expect(innings.every((i) => i.balls.length === 0 && i.bat.length > 0)).toBe(true);
  });
});
