import type { Command } from '@bidbowl/engine';
import { phaseKey, resultEvent, type GameEnd, type Snapshot } from '../domain/snapshot.js';
import { ConnectionRegistry } from './connections.js';
import type { Clock, Connection, Engine, EventPublisher, Log, SnapshotStore, Timer } from './ports.js';

export interface Timings {
  awayMs: number;
  abandonMs: number;
  retainMs: number;
  saveDebounceMs: number;
  publishRetryMs: number;
  emoteMs: number;
}

export const DEFAULT_TIMINGS: Timings = {
  awayMs: 15_000,
  abandonMs: 120_000,
  retainMs: 5 * 60_000,
  saveDebounceMs: 500,
  publishRetryMs: 2_000,
  emoteMs: 2_000,
};

export interface RuntimeDeps {
  engine: Engine;
  snapshots: SnapshotStore;
  publisher: EventPublisher;
  clock: Clock;
  log: Log;
  timings: Timings;
}

type Rejection = (error: { code: string; message: string }) => void;

/** wait this long before ticking again when a tick was due but changed nothing */
const IDLE_TICK_MS = 50;

/** One running game: applies commands one at a time, tells the seats, keeps the clock and saves. */
export class GameRuntime {
  private readonly connections = new ConnectionRegistry();
  private readonly commands: { command: Command; reject?: Rejection }[] = [];
  private readonly awayTimers = new Map<number, Timer>();
  private readonly lastEmote = new Map<number, number>();
  private abandonTimer: Timer | null = null;
  private wakeTimer: Timer | null = null;
  private saveTimer: Timer | null = null;
  private endTimer: Timer | null = null;
  private saving: Promise<void> = Promise.resolve();
  private draining = false;
  private stopped = false;
  private seq = 0;
  private savedPhase = '';

  constructor(
    private snapshot: Snapshot,
    private readonly deps: RuntimeDeps,
    private readonly onFree: (gameId: string) => void,
  ) {}

  get gameId(): string {
    return this.snapshot.gameId;
  }

  get state() {
    return this.snapshot.state;
  }

  status(): 'live' | 'finished' | 'gone' {
    const end = this.snapshot.end;
    if (!end) return 'live';
    return end.type === 'game.finished' ? 'finished' : 'gone';
  }

  userAt(seat: number): string | null {
    return this.snapshot.userIds[seat] ?? null;
  }

  start(): void {
    if (this.snapshot.end) {
      this.conclude(this.snapshot.end);
      return;
    }
    for (const [seat, userId] of this.snapshot.userIds.entries()) if (userId) this.watchSeat(seat);
    this.watchAbandon();
    if (this.state.phase === 'finished') {
      this.finish('game.finished');
      return;
    }
    this.save();
    this.schedule();
  }

  attach(connection: Connection): void {
    const { seat } = connection;
    const previous = this.connections.attach(connection);
    previous?.close('replaced');
    this.clear(this.awayTimers.get(seat));
    this.awayTimers.delete(seat);
    this.clear(this.abandonTimer);
    this.abandonTimer = null;
    connection.send({
      t: 'hello',
      now: this.deps.clock.now(),
      view: this.deps.engine.viewFor(this.state, seat),
      seat,
      seatsOnline: this.connections.online(),
    });
    this.sendPresence();
    if (!this.snapshot.end && this.state.teams[seat]?.away) {
      this.dispatch({ type: 'SET_AWAY', seat, away: false });
    }
  }

  detach(connection: Connection): void {
    if (this.stopped || !this.connections.detach(connection)) return;
    this.sendPresence();
    if (this.snapshot.end) return;
    this.watchSeat(connection.seat);
    this.watchAbandon();
  }

  dispatch(command: Command, reject?: Rejection): void {
    this.commands.push({ command, reject });
    if (this.draining) return;
    this.draining = true;
    let changed = false;
    let next: (typeof this.commands)[number] | undefined;
    while ((next = this.commands.shift())) changed = this.apply(next.command, next.reject) || changed;
    this.draining = false;
    if (this.snapshot.end) return;
    if (this.state.phase === 'finished') this.finish('game.finished');
    else this.schedule(command.type === 'TICK' && !changed ? IDLE_TICK_MS : 0);
  }

  /** The user gave the game up: the computer keeps the seat and the result no longer counts for them. */
  quit(userId: string): void {
    const seat = this.snapshot.userIds.indexOf(userId);
    if (seat < 0 || this.snapshot.end || this.stopped) return;
    this.snapshot = { ...this.snapshot, userIds: this.snapshot.userIds.map((id, i) => (i === seat ? null : id)) };
    this.clear(this.awayTimers.get(seat));
    this.awayTimers.delete(seat);
    this.connections.remove(seat)?.close('gone');
    this.sendPresence();
    this.save();
    this.dispatch({ type: 'SET_AWAY', seat, away: true });
    this.watchAbandon();
  }

  emote(seat: number, key: string): boolean {
    const now = this.deps.clock.now();
    if (now - (this.lastEmote.get(seat) ?? -Infinity) < this.deps.timings.emoteMs) return false;
    this.lastEmote.set(seat, now);
    this.connections.notify(() => ({ t: 'emote', seat, key }));
    return true;
  }

  /** Shutdown: save what we have and tell clients to reconnect. */
  async stop(): Promise<void> {
    const alreadyStopped = this.stopped;
    this.cancelTimers();
    this.stopped = true;
    if (!alreadyStopped) this.save();
    this.connections.closeAll('restart');
    await this.saving;
  }

  private apply(command: Command, reject?: Rejection): boolean {
    if (this.snapshot.end) {
      reject?.({ code: 'GAME_OVER', message: 'This game has ended.' });
      return false;
    }
    const now = this.deps.clock.now();
    let result;
    try {
      result = this.deps.engine.step(this.state, command, now);
    } catch (err) {
      this.deps.log.error({ err, gameId: this.gameId, command: command.type }, 'engine threw');
      reject?.({ code: 'INTERNAL', message: 'That did not work. Try again.' });
      return false;
    }
    if (result.error) {
      reject?.(result.error);
      return false;
    }
    if (result.state === this.state && !result.events.length) return false;
    this.snapshot = { ...this.snapshot, state: result.state };
    this.seq += 1;
    this.connections.notify((seat) => ({
      t: 'update',
      now,
      seq: this.seq,
      view: this.deps.engine.viewFor(result.state, seat),
      events: result.events,
    }));
    this.persist();
    return true;
  }

  private schedule(minDelay = 0): void {
    this.clear(this.wakeTimer);
    this.wakeTimer = null;
    if (this.stopped) return;
    const at = this.deps.engine.nextWakeAt(this.state);
    if (at === null) return;
    const delay = Math.min(Math.max(at - this.deps.clock.now(), minDelay), 2 ** 31 - 1);
    this.wakeTimer = this.deps.clock.setTimeout(() => this.dispatch({ type: 'TICK' }), delay);
  }

  private watchSeat(seat: number): void {
    this.clear(this.awayTimers.get(seat));
    this.awayTimers.set(
      seat,
      this.deps.clock.setTimeout(() => {
        this.awayTimers.delete(seat);
        if (!this.connections.isOnline(seat)) this.dispatch({ type: 'SET_AWAY', seat, away: true });
      }, this.deps.timings.awayMs),
    );
  }

  private watchAbandon(): void {
    if (this.connections.online().length || this.abandonTimer !== null) return;
    this.abandonTimer = this.deps.clock.setTimeout(() => {
      this.abandonTimer = null;
      if (!this.connections.online().length && !this.snapshot.end) this.finish('game.abandoned');
    }, this.deps.timings.abandonMs);
  }

  private sendPresence(): void {
    const seatsOnline = this.connections.online();
    this.connections.notify(() => ({ t: 'presence', seatsOnline }));
  }

  private persist(): void {
    if (phaseKey(this.state) !== this.savedPhase) this.save();
    else if (this.saveTimer === null) {
      this.saveTimer = this.deps.clock.setTimeout(() => this.save(), this.deps.timings.saveDebounceMs);
    }
  }

  private save(): void {
    this.clear(this.saveTimer);
    this.saveTimer = null;
    this.savedPhase = phaseKey(this.state);
    const snapshot = { ...this.snapshot, savedAt: this.deps.clock.now() };
    // chained so an older state can never land after a newer one
    this.saving = this.saving
      .then(() => this.deps.snapshots.save(snapshot))
      .catch((err) => this.deps.log.warn({ err, gameId: this.gameId }, 'could not save snapshot'));
  }

  private finish(type: GameEnd['type']): void {
    const end: GameEnd = { type, at: this.deps.clock.now(), published: false };
    this.cancelTimers();
    this.snapshot = { ...this.snapshot, end };
    this.save();
    this.deps.log.info({ gameId: this.gameId, type }, 'game over');
    this.conclude(end);
  }

  private conclude(end: GameEnd): void {
    if (!end.published) {
      void this.publish(end);
    } else if (end.type === 'game.abandoned') {
      this.free();
    } else {
      const left = end.at + this.deps.timings.retainMs - this.deps.clock.now();
      this.endTimer = this.deps.clock.setTimeout(() => this.free(), Math.max(left, 0));
    }
  }

  private async publish(end: GameEnd): Promise<void> {
    try {
      await this.deps.publisher.publish(resultEvent(this.snapshot, end));
    } catch (err) {
      this.deps.log.warn({ err, gameId: this.gameId }, 'could not publish result, retrying');
      if (!this.stopped) {
        this.endTimer = this.deps.clock.setTimeout(() => void this.publish(end), this.deps.timings.publishRetryMs);
      }
      return;
    }
    const published = { ...end, published: true };
    this.snapshot = { ...this.snapshot, end: published };
    if (this.stopped) return;
    this.save();
    this.conclude(published);
  }

  private free(): void {
    this.cancelTimers();
    this.stopped = true;
    this.connections.closeAll('gone');
    this.saving = this.saving
      .then(() => this.deps.snapshots.delete(this.gameId))
      .catch((err) => this.deps.log.warn({ err, gameId: this.gameId }, 'could not delete snapshot'));
    this.onFree(this.gameId);
  }

  private cancelTimers(): void {
    for (const t of [...this.awayTimers.values(), this.abandonTimer, this.wakeTimer, this.saveTimer, this.endTimer]) {
      this.clear(t);
    }
    this.awayTimers.clear();
    this.abandonTimer = this.wakeTimer = this.saveTimer = this.endTimer = null;
  }

  private clear(timer: Timer): void {
    if (timer !== null && timer !== undefined) this.deps.clock.clearTimeout(timer);
  }
}
