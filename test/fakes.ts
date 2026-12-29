import { createHmac } from 'node:crypto';
import type { Command, GameState } from '@bidbowl/engine';
import type {
  Clock,
  Connection,
  Engine,
  EventPublisher,
  ServerMessage,
  SnapshotStore,
} from '../src/application/ports.js';
import type { NewGame } from '../src/application/registry.js';
import { DEFAULT_TIMINGS, type RuntimeDeps } from '../src/application/runtime.js';
import type { ResultEvent, Snapshot } from '../src/domain/snapshot.js';

export class FakeClock implements Clock {
  time = 1_000_000;
  private seq = 0;
  private timers = new Map<number, { at: number; run: () => void }>();
  now = () => this.time;
  setTimeout = (run: () => void, ms: number) => {
    this.timers.set(++this.seq, { at: this.time + ms, run });
    return this.seq;
  };
  clearTimeout = (id: unknown) => void this.timers.delete(id as number);

  /** Runs due timers in order, letting promises settle in between. */
  async advance(ms: number): Promise<void> {
    const until = this.time + ms;
    for (;;) {
      await settle();
      const due = [...this.timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.time = Math.max(this.time, due[1].at);
      due[1].run();
    }
    this.time = until;
    await settle();
  }
}

export const settle = () => new Promise<void>((r) => setImmediate(r));

export class MemorySnapshots implements SnapshotStore {
  data = new Map<string, string>();
  saves = 0;
  async save(s: Snapshot) {
    this.saves++;
    this.data.set(s.gameId, JSON.stringify(s));
  }
  async load(id: string) {
    const raw = this.data.get(id);
    return raw ? (JSON.parse(raw) as Snapshot) : null;
  }
  async list() {
    return [...this.data.values()].map((v) => JSON.parse(v) as Snapshot);
  }
  async delete(id: string) {
    this.data.delete(id);
  }
  async ping() {}
}

export class MemoryPublisher implements EventPublisher {
  events: ResultEvent[] = [];
  failures = 0;
  async publish(event: ResultEvent) {
    if (this.failures > 0) {
      this.failures--;
      throw new Error('stream unavailable');
    }
    this.events.push(event);
  }
}

/** Just enough of a game for the runtime: one deadline that ends it, passes are counted. */
export const fakeEngine: Engine = {
  createGame: ({ seats, now }) =>
    ({
      phase: 'auction',
      phaseDeadline: now + 600_000,
      teams: seats.map((s, seat) => ({ ...s, seat, away: false })),
      auction: { lot: null },
      matches: {},
      fixtures: [],
      awards: null,
      cpuPlans: {},
      passes: 0,
    }) as unknown as GameState,
  step(state, command: Command, now) {
    if (command.type === 'TICK') {
      if (state.phaseDeadline === null || now < state.phaseDeadline) return { state, events: [] };
      return { state: { ...state, phase: 'finished', phaseDeadline: null }, events: [] };
    }
    if (command.type === 'PASS') {
      const passes = (state as unknown as { passes: number }).passes + 1;
      return { state: { ...state, passes } as GameState, events: [{ type: 'SEAT_PASSED', seat: command.seat }] };
    }
    if (command.type === 'SET_AWAY') {
      if (state.teams[command.seat]!.away === command.away) return { state, events: [] };
      const teams = state.teams.map((t) => (t.seat === command.seat ? { ...t, away: command.away } : t));
      return { state: { ...state, teams }, events: [{ type: 'SEAT_AWAY', seat: command.seat, away: command.away }] };
    }
    return { state, events: [], error: { code: 'NOPE', message: 'Not allowed here' } };
  },
  nextWakeAt: (state) => state.phaseDeadline,
  viewFor: (state, seat) => ({ ...state, you: seat }) as never,
};

export function deps() {
  const clock = new FakeClock();
  const snapshots = new MemorySnapshots();
  const publisher = new MemoryPublisher();
  const log = { info() {}, warn() {}, error() {} };
  const all: RuntimeDeps & { clock: FakeClock; snapshots: MemorySnapshots; publisher: MemoryPublisher } = {
    engine: fakeEngine,
    clock,
    snapshots,
    publisher,
    log,
    timings: DEFAULT_TIMINGS,
  };
  return all;
}

export class FakeConnection implements Connection {
  messages: ServerMessage[] = [];
  closed: string | null = null;
  constructor(readonly seat: number) {}
  send(m: ServerMessage) {
    this.messages.push(m);
  }
  close(reason: string) {
    this.closed = reason;
  }
  last<T extends ServerMessage['t']>(t: T) {
    return this.messages.filter((m): m is Extract<ServerMessage, { t: T }> => m.t === t).at(-1);
  }
}

export const newGame = (gameId = 'g1', humans = 2): NewGame => ({
  gameId,
  source: 'online',
  format: 'blitz',
  tournament: 'knockout',
  seats: Array.from({ length: Math.max(humans, 2) }, (_, i) => ({
    userId: i < humans ? `u${i}` : null,
    name: `Team ${i + 1}`,
    color: ['#E5402A', '#F5860A', '#F4C20D', '#2F7DE1'][i]!,
    emblem: ['falcon', 'tiger', 'bull', 'comet'][i]!,
    control: i < humans ? 'human' : 'cpu',
  })),
});

export function sign(claims: object, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}
