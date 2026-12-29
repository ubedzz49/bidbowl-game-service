import { createGame, nextWakeAt, rulesFor, step, viewFor, type Rules } from '@bidbowl/engine';
import type { Engine } from '../application/ports.js';

export function engineAdapter(msOverrides: Partial<Rules['ms']> = {}): Engine {
  return {
    createGame: ({ seed, format, tournament, seats, now }) => {
      const rules = rulesFor(format);
      return createGame({
        seed,
        now,
        seats,
        manualMatches: false,
        rules: { ...rules, tournament, clock: 'live', ms: { ...rules.ms, ...msOverrides } },
      });
    },
    step,
    nextWakeAt,
    viewFor,
  };
}
