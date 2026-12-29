import { createHmac, timingSafeEqual } from 'node:crypto';

export interface TicketClaims {
  gameId: string;
  seat: number;
  userId: string;
  exp: number; // epoch ms
}

export function verifyTicket(ticket: string, secret: string, now: number): TicketClaims | null {
  const [payload, mac, extra] = ticket.split('.');
  if (!payload || !mac || extra !== undefined) return null;
  const expected = Buffer.from(createHmac('sha256', secret).update(payload).digest('base64url'));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Partial<TicketClaims>;
    if (typeof c.gameId !== 'string' || typeof c.userId !== 'string' || !Number.isInteger(c.seat)) return null;
    if (typeof c.exp !== 'number' || c.exp <= now) return null;
    return c as TicketClaims;
  } catch {
    return null;
  }
}
