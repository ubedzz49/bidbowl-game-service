import { randomInt } from 'node:crypto';
import type { FormatId, SeatSetup, TournamentKind } from '@bidbowl/engine';
import { shiftDeadlines, type GameSource, type Snapshot } from '../domain/snapshot.js';
import { GameRuntime, type RuntimeDeps } from './runtime.js';

export interface NewGame {
  gameId: string;
  source: GameSource;
  roomCode?: string;
  format: FormatId;
  tournament: TournamentKind;
  seats: (SeatSetup & { userId: string | null })[];
}

export class RuntimeRegistry {
  private readonly games = new Map<string, GameRuntime>();
  private readonly creating = new Map<string, Promise<void>>();

  constructor(private readonly deps: RuntimeDeps) {}

  get(gameId: string): GameRuntime | undefined {
    return this.games.get(gameId);
  }

  status(gameId: string): 'live' | 'finished' | 'gone' {
    return this.games.get(gameId)?.status() ?? 'gone';
  }

  /** Idempotent on gameId, including calls that arrive while the first is still running. */
  create(game: NewGame): Promise<void> {
    if (this.games.has(game.gameId)) return Promise.resolve();
    let pending = this.creating.get(game.gameId);
    if (!pending) {
      pending = this.build(game).finally(() => this.creating.delete(game.gameId));
      this.creating.set(game.gameId, pending);
    }
    return pending;
  }

  async resume(): Promise<number> {
    for (const saved of await this.deps.snapshots.list()) {
      try {
        const now = this.deps.clock.now();
        this.run({ ...saved, state: shiftDeadlines(saved.state, now - saved.savedAt), savedAt: now });
      } catch (err) {
        this.deps.log.error({ err, gameId: saved.gameId }, 'could not resume game');
      }
    }
    return this.games.size;
  }

  async stop(): Promise<void> {
    await Promise.all([...this.games.values()].map((g) => g.stop()));
    this.games.clear();
  }

  private async build(game: NewGame): Promise<void> {
    const saved = await this.deps.snapshots.load(game.gameId);
    if (saved) {
      this.run(saved);
      return;
    }
    const now = this.deps.clock.now();
    const state = this.deps.engine.createGame({
      seed: randomInt(2 ** 31),
      format: game.format,
      tournament: game.tournament,
      seats: game.seats.map(({ userId: _userId, ...seat }) => seat),
      now,
    });
    const snapshot: Snapshot = {
      gameId: game.gameId,
      source: game.source,
      roomCode: game.roomCode,
      format: game.format,
      tournament: game.tournament,
      userIds: game.seats.map((s) => (s.control === 'human' ? s.userId : null)),
      state,
      savedAt: now,
    };
    // saved before answering, so an acknowledged game survives a crash
    await this.deps.snapshots.save(snapshot);
    this.run(snapshot);
  }

  private run(snapshot: Snapshot): void {
    const runtime = new GameRuntime(snapshot, this.deps, (id) => this.games.delete(id));
    this.games.set(snapshot.gameId, runtime);
    runtime.start();
  }
}
