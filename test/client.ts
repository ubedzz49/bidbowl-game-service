import { eligibleBatters, eligibleBowlers, canBid, nextBid, suggestLineup, type GameView } from '@bidbowl/engine';
import { WebSocket } from 'ws';
import type { ServerMessage } from '../src/application/ports.js';

export class Client {
  messages: ServerMessage[] = [];
  view: GameView | null = null;
  closeCode: number | null = null;
  private ws!: WebSocket;
  private nextId = 1;
  private waiting = false;

  constructor(
    private readonly url: string,
    private readonly bot?: { seat: number },
    private readonly onMessage?: (m: ServerMessage) => void,
  ) {}

  connect(): Promise<void> {
    this.closeCode = null;
    this.ws = new WebSocket(this.url);
    this.ws.on('close', (code) => (this.closeCode = code));
    this.ws.on('error', () => {});
    this.ws.on('message', (data) => {
      const m = JSON.parse(data.toString()) as ServerMessage;
      this.messages.push(m);
      if (this.messages.length > 500) this.messages.splice(0, 250);
      if (m.t === 'hello' || m.t === 'update') this.view = m.view;
      this.onMessage?.(m);
      if (this.bot && (m.t === 'hello' || m.t === 'update')) this.think();
    });
    return new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
  }

  send(data: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(typeof data === 'string' ? data : JSON.stringify(data));
    }
  }

  drop(): void {
    this.ws.terminate();
  }

  close(): void {
    this.ws.close();
  }

  cmd(cmd: object): number {
    const id = this.nextId++;
    this.send({ t: 'cmd', id, cmd });
    return id;
  }

  /** Answers a little later, and once, so a burst of updates cannot exceed the rate limit. */
  private think(): void {
    if (this.waiting) return;
    this.waiting = true;
    setTimeout(() => {
      this.waiting = false;
      this.act();
    }, 60);
  }

  private act(): void {
    const view = this.view;
    const seat = this.bot!.seat;
    if (!view || view.teams[seat]?.away) return;
    if (view.phase === 'auction') {
      const lot = view.auction.lot;
      if (!lot || lot.status !== 'open' || lot.leader === seat || lot.passed.includes(seat)) return;
      const amount = nextBid(view);
      if ((lot.playerId + seat) % 4 === 0 && amount <= 300 && canBid(view, seat).ok) this.cmd({ type: 'BID', amount });
      else this.cmd({ type: 'PASS' });
    } else if (view.phase === 'squads') {
      this.cmd({ type: 'READY' });
    } else if (view.phase === 'tournament') {
      for (const m of Object.values(view.matches)) {
        if (!m.waitingOn.includes(seat)) continue;
        const inn = m.innings[m.current];
        const matchId = m.id;
        if (m.phase === 'lineup') this.cmd({ type: 'SET_LINEUP', matchId, order: suggestLineup(view, seat) });
        else if (m.phase === 'toss') this.cmd({ type: 'TOSS_CHOICE', matchId, choice: 'bat' });
        else if (m.phase === 'pickBowler') {
          this.cmd({ type: 'PICK_BOWLER', matchId, playerId: eligibleBowlers(view, matchId)[0] });
        } else if (m.phase === 'pickBatter') {
          this.cmd({ type: 'PICK_BATTER', matchId, playerId: eligibleBatters(view, matchId)[0] });
        } else if (m.phase === 'ball' && inn) {
          if (inn.battingSeat === seat) this.cmd({ type: 'BAT_CHOICE', matchId, intent: 'rotate', timing: 1 });
          else this.cmd({ type: 'BOWL_CHOICE', matchId, delivery: 'good' });
        }
      }
    }
  }
}
