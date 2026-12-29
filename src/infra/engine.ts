import { randomInt } from 'node:crypto';
import { createGame, nextWakeAt, rulesFor, step, viewFor, type GameView, type Rules } from '@bidbowl/engine';
import type { Engine } from '../application/ports.js';

/**
 * The engine's generator has 32 bits of state and each ball shows some of its output, enough for a script to
 * work out the state and predict every later ball. So every step here starts from a fresh, unguessable state.
 */
const guarded: typeof step = (state, command, now) => {
  const reseeded = { ...state, rngState: randomInt(2 ** 32) | 0 };
  const result = step(reseeded, command, now);
  return result.state === reseeded ? { ...result, state } : result;
};

/** Balls of innings that are over are not shown anywhere, and in a long league they would be most of the traffic. */
export function trimHistory(view: GameView): GameView {
  const matches = Object.fromEntries(
    Object.entries(view.matches).map(([id, m]) => [
      id,
      { ...m, innings: m.innings.map((inn, i) => (m.closed || i < m.current ? { ...inn, balls: [] } : inn)) },
    ]),
  );
  return { ...view, matches };
}

export function engineAdapter(msOverrides: Partial<Rules['ms']> = {}): Engine {
  return {
    createGame: ({ seed, format, tournament, seats, now }) => {
      const rules = rulesFor(format);
      return createGame({
        seed,
        now,
        seats,
        manualMatches: false,
        random: () => randomInt(2 ** 32) / 2 ** 32,
        rules: { ...rules, tournament, clock: 'live', ms: { ...rules.ms, ...msOverrides } },
      });
    },
    step: guarded,
    nextWakeAt,
    viewFor: (state, seat) => trimHistory(viewFor(state, seat)),
  };
}
