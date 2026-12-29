import type { BatIntent, Command, Delivery } from '@bidbowl/engine';

const INTENTS: readonly BatIntent[] = ['defend', 'rotate', 'attack', 'slog'];
const DELIVERIES: readonly Delivery[] = ['good', 'yorker', 'bouncer', 'slower'];
const MAX_ORDER = 20;

/**
 * Rebuilds a client command from the fields it is allowed to carry. The seat always comes from the
 * ticket, server only commands are refused and `timing` is never copied.
 */
export function parseCommand(raw: unknown, seat: number): Command | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  const int = (v: unknown): v is number => Number.isSafeInteger(v);
  const matchId = typeof c.matchId === 'string' && /^r\d{1,3}m\d{1,3}$/.test(c.matchId) ? c.matchId : null;

  switch (c.type) {
    case 'BID':
      return int(c.amount) || (typeof c.amount === 'number' && Number.isFinite(c.amount))
        ? { type: 'BID', seat, amount: c.amount as number }
        : null;
    case 'PASS':
      return { type: 'PASS', seat };
    case 'READY':
      return { type: 'READY', seat };
  }
  if (!matchId) return null;
  switch (c.type) {
    case 'SET_LINEUP':
      return Array.isArray(c.order) && c.order.length <= MAX_ORDER && c.order.every(int)
        ? { type: 'SET_LINEUP', matchId, seat, order: [...c.order] }
        : null;
    case 'TOSS_CHOICE':
      return c.choice === 'bat' || c.choice === 'bowl' ? { type: 'TOSS_CHOICE', matchId, seat, choice: c.choice } : null;
    case 'PICK_BOWLER':
    case 'PICK_BATTER':
      return int(c.playerId) ? { type: c.type, matchId, seat, playerId: c.playerId } : null;
    case 'BAT_CHOICE':
      return INTENTS.includes(c.intent as BatIntent)
        ? { type: 'BAT_CHOICE', matchId, seat, intent: c.intent as BatIntent }
        : null;
    case 'BOWL_CHOICE':
      return DELIVERIES.includes(c.delivery as Delivery)
        ? { type: 'BOWL_CHOICE', matchId, seat, delivery: c.delivery as Delivery }
        : null;
    case 'IMPACT_SWAP':
      return int(c.outId) && int(c.inId) ? { type: 'IMPACT_SWAP', matchId, seat, outId: c.outId, inId: c.inId } : null;
    default:
      return null;
  }
}
