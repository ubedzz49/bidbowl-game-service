import type { Awards, FormatId, GameState, TournamentKind } from '@bidbowl/engine';

export type GameSource = 'online' | 'friends';

export interface GameEnd {
  type: 'game.finished' | 'game.abandoned';
  at: number;
  published: boolean;
}

export interface Snapshot {
  gameId: string;
  source: GameSource;
  roomCode?: string;
  format: FormatId;
  tournament: TournamentKind;
  userIds: (string | null)[];
  state: GameState;
  savedAt: number;
  end?: GameEnd;
}

export interface ResultEvent {
  type: GameEnd['type'];
  gameId: string;
  source: GameSource;
  format: FormatId;
  finishedAt: number;
  seats: {
    seat: number;
    userId: string | null;
    teamName: string;
    color: string;
    emblem: string;
    /** 1 is the champion; 0 when the game was abandoned before a ranking existed */
    rank: number;
    wins: number;
    losses: number;
  }[];
  awards: Awards | null;
}

export function resultEvent(snapshot: Snapshot, end: GameEnd): ResultEvent {
  const { state, gameId, source, format, userIds } = snapshot;
  return {
    type: end.type,
    gameId,
    source,
    format,
    finishedAt: end.at,
    seats: state.teams.map((team) => {
      const played = state.fixtures.filter(
        (f) => f.status === 'done' && (f.home === team.seat || f.away === team.seat),
      );
      const wins = played.filter((f) => f.winner === team.seat).length;
      return {
        seat: team.seat,
        userId: userIds[team.seat] ?? null,
        teamName: team.name,
        color: team.color,
        emblem: team.emblem,
        rank: (state.awards?.ranking.indexOf(team.seat) ?? -1) + 1,
        wins,
        losses: played.length - wins,
      };
    }),
    awards: state.awards,
  };
}

/** Moves every pending deadline forward, so time spent down is not charged to the players. */
export function shiftDeadlines(state: GameState, delta: number): GameState {
  if (delta <= 0) return state;
  const next = structuredClone(state);
  const lot = next.auction.lot;
  if (lot) lot.endsAt += delta;
  if (next.phaseDeadline !== null) next.phaseDeadline += delta;
  for (const match of Object.values(next.matches)) if (match.deadline !== null) match.deadline += delta;
  for (const plan of Object.values(next.cpuPlans)) plan.at += delta;
  return next;
}

/** Changes whenever the game moves to a new stage, which is worth saving without waiting. */
export function phaseKey(state: GameState): string {
  const matches = Object.values(state.matches).map((m) => `${m.id}:${m.phase}:${m.current}`);
  const lot = state.auction.lot;
  return [state.phase, lot ? `${lot.playerId}:${lot.status}` : '', ...matches].join('|');
}
