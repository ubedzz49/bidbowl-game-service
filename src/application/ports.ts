import type { Command, FormatId, GameState, GameView, SeatSetup, StepResult, TournamentKind } from '@bidbowl/engine';
import type { ResultEvent, Snapshot } from '../domain/snapshot.js';

export interface Engine {
  createGame(input: {
    seed: number;
    format: FormatId;
    tournament: TournamentKind;
    seats: SeatSetup[];
    now: number;
  }): GameState;
  step(state: GameState, command: Command, now: number): StepResult;
  nextWakeAt(state: GameState): number | null;
  viewFor(state: GameState, seat: number | null): GameView;
}

export interface SnapshotStore {
  save(snapshot: Snapshot): Promise<void>;
  load(gameId: string): Promise<Snapshot | null>;
  list(): Promise<Snapshot[]>;
  delete(gameId: string): Promise<void>;
  ping(): Promise<void>;
}

export interface EventPublisher {
  publish(event: ResultEvent): Promise<void>;
}

export type Timer = unknown;

export interface Clock {
  now(): number;
  setTimeout(run: () => void, ms: number): Timer;
  clearTimeout(timer: Timer): void;
}

export interface Log {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export type ServerMessage =
  | { t: 'hello'; now: number; view: GameView; seat: number; seatsOnline: number[] }
  | { t: 'update'; now: number; seq: number; view: GameView; events: StepResult['events'] }
  | { t: 'reject'; id: number; code: string; message: string }
  | { t: 'pong'; ts: number; now: number }
  | { t: 'emote'; seat: number; key: string }
  | { t: 'presence'; seatsOnline: number[] }
  | { t: 'bye'; reason: string };

/** A watcher of one seat; the websocket layer implements it. */
export interface Connection {
  readonly seat: number;
  send(message: ServerMessage): void;
  close(reason: string): void;
}
