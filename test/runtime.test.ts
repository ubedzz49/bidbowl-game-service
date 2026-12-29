import { beforeEach, describe, expect, it } from 'vitest';
import { RuntimeRegistry } from '../src/application/registry.js';
import { FakeConnection, deps, newGame } from './fakes.js';

describe('game runtime', () => {
  let d: ReturnType<typeof deps>;
  let registry: RuntimeRegistry;
  beforeEach(async () => {
    d = deps();
    registry = new RuntimeRegistry(d);
    await registry.create(newGame());
  });
  const game = () => registry.get('g1')!;
  const connect = (seat: number) => {
    const c = new FakeConnection(seat);
    game().attach(c);
    return c;
  };

  it('creates once per gameId, even when called concurrently', async () => {
    const first = game();
    await Promise.all([registry.create(newGame()), registry.create(newGame())]);
    await Promise.all([registry.create(newGame('g2')), registry.create(newGame('g2'))]);
    expect(game()).toBe(first);
    expect(d.snapshots.data.size).toBe(2);
  });

  it('greets with the seat view and sends updates with a sequence', () => {
    const a = connect(0);
    const b = connect(1);
    expect(a.messages[0]).toMatchObject({ t: 'hello', seat: 0, seatsOnline: [0] });
    expect(a.last('presence')!.seatsOnline).toEqual([0, 1]);
    game().dispatch({ type: 'PASS', seat: 0 });
    game().dispatch({ type: 'PASS', seat: 1 });
    expect(a.last('update')).toMatchObject({ seq: 2, view: { you: 0 } });
    expect(b.last('update')).toMatchObject({ seq: 2, view: { you: 1 } });
  });

  it('reports a rejected command to the sender only', () => {
    const errors: string[] = [];
    game().dispatch({ type: 'READY', seat: 0 }, (e) => errors.push(e.code));
    expect(errors).toEqual(['NOPE']);
  });

  it('replaces an older socket for the same seat', () => {
    const old = connect(0);
    const fresh = connect(0);
    expect(old.closed).toBe('replaced');
    game().detach(old);
    game().dispatch({ type: 'PASS', seat: 0 });
    expect(fresh.last('update')).toBeDefined();
  });

  it('marks a seat away after 15s offline and back on return', async () => {
    const a = connect(0);
    connect(1);
    game().detach(a);
    await d.clock.advance(14_999);
    expect(game().state.teams[0]!.away).toBe(false);
    await d.clock.advance(1);
    expect(game().state.teams[0]!.away).toBe(true);
    connect(0);
    expect(game().state.teams[0]!.away).toBe(false);
  });

  it('keeps a quick reconnect from being marked away', async () => {
    const a = connect(0);
    game().detach(a);
    await d.clock.advance(5_000);
    connect(0);
    await d.clock.advance(20_000);
    expect(game().state.teams[0]!.away).toBe(false);
  });

  it('abandons after 120s without humans and publishes it', async () => {
    const a = connect(0);
    await d.clock.advance(200_000);
    game().detach(a);
    await d.clock.advance(119_000);
    expect(registry.status('g1')).toBe('live');
    await d.clock.advance(1_000);
    expect(registry.status('g1')).toBe('gone');
    expect(d.publisher.events).toMatchObject([{ type: 'game.abandoned', gameId: 'g1', awards: null }]);
    expect(d.snapshots.data.size).toBe(0);
  });

  it('publishes a finished game once, retrying, and frees it after five minutes', async () => {
    d.publisher.failures = 2;
    const a = connect(0);
    await d.clock.advance(600_000);
    expect(registry.status('g1')).toBe('finished');
    expect(d.publisher.events).toHaveLength(0);
    await d.clock.advance(4_000);
    expect(d.publisher.events).toMatchObject([
      { type: 'game.finished', source: 'online', seats: [{ seat: 0, userId: 'u0', rank: 0 }, { userId: 'u1' }] },
    ]);
    const errors: string[] = [];
    game().dispatch({ type: 'PASS', seat: 0 }, (e) => errors.push(e.code));
    expect(errors).toEqual(['GAME_OVER']);
    await d.clock.advance(5 * 60_000);
    expect(registry.status('g1')).toBe('gone');
    expect(a.closed).toBe('gone');
    expect(d.snapshots.data.size).toBe(0);
    expect(d.publisher.events).toHaveLength(1);
  });

  it('saves at most once per 500ms of activity, and at once when the phase changes', async () => {
    connect(0);
    const before = d.snapshots.saves;
    for (let i = 0; i < 10; i++) game().dispatch({ type: 'PASS', seat: 0 });
    await d.clock.advance(499);
    expect(d.snapshots.saves).toBe(before);
    await d.clock.advance(1);
    expect(d.snapshots.saves).toBe(before + 1);
    await d.clock.advance(600_000 - 500);
    expect(JSON.parse(d.snapshots.data.get('g1')!)).toMatchObject({ state: { phase: 'finished' } });
  });

  it('gives a quitter\'s seat to the computer for good', async () => {
    const a = connect(0);
    connect(1);
    const user = game().userAt(0)!;
    game().quit(user);
    expect(a.closed).toBe('gone');
    expect(game().state.teams[0]!.away).toBe(true);
    expect(game().userAt(0)).toBeNull();
    expect(game().state.teams[1]!.away).toBe(false);
  });

  it('allows one emote per seat every two seconds', async () => {
    const a = connect(0);
    expect(game().emote(0, 'gg')).toBe(true);
    expect(game().emote(0, 'gg')).toBe(false);
    expect(game().emote(1, 'gg')).toBe(true);
    await d.clock.advance(2_000);
    expect(game().emote(0, 'wow')).toBe(true);
    expect(a.last('emote')).toEqual({ t: 'emote', seat: 0, key: 'wow' });
  });

  it('resumes saved games with the time left unchanged', async () => {
    await d.clock.advance(100_000);
    game().dispatch({ type: 'PASS', seat: 0 });
    await registry.stop();
    await d.clock.advance(3_600_000);

    const next = new RuntimeRegistry(d);
    expect(await next.resume()).toBe(1);
    await d.clock.advance(1);
    expect(next.status('g1')).toBe('live');
    expect(next.get('g1')!.state.phaseDeadline! - d.clock.now()).toBe(500_000 - 1);
  });
});
