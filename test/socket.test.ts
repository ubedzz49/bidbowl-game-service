import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { startServer } from '../src/server.js';
import { MAX_BUFFERED_BYTES, deliver } from '../src/ws/socket.js';
import { Client } from './client.js';
import { deps, newGame, sign } from './fakes.js';

const SECRET = 'ticket-secret';

describe('http and websocket', () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  let d: ReturnType<typeof deps>;
  let base: string;
  const clients: Client[] = [];

  beforeEach(async () => {
    d = deps();
    server = await startServer({ ...d, ticketSecret: SECRET, internalToken: 'internal' }, 0);
    base = `127.0.0.1:${server.port}`;
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.drop();
    await server.close();
  });

  const post = (body: string, token = 'internal') =>
    fetch(`http://${base}/internal/games`, { method: 'POST', headers: { 'x-internal-token': token }, body });
  const ticket = (over: object = {}) =>
    sign({ gameId: 'g1', seat: 0, userId: 'u0', exp: d.clock.now() + 1_000, ...over }, SECRET);
  async function client(t = ticket()) {
    const c = new Client(`ws://${base}/game/ws?ticket=${t}`);
    clients.push(c);
    await c.connect();
    return c;
  }
  const until = (check: () => unknown) => expect.poll(check, { timeout: 2_000, interval: 10 }).toBeTruthy();

  it('serves health and guards internal routes', async () => {
    expect((await fetch(`http://${base}/healthz`)).status).toBe(200);
    expect((await fetch(`http://${base}/readyz`)).status).toBe(200);
    expect((await post('{}', 'wrong')).status).toBe(401);
    expect((await fetch(`http://${base}/internal/games/g1`)).status).toBe(401);
    expect((await post('{nope')).status).toBe(400);
    expect((await post('{"gameId":"g1"}')).status).toBe(400);
    expect((await post('x'.repeat(70_000))).status).toBe(400);
    expect((await post(JSON.stringify(newGame()))).status).toBe(201);
    expect((await post(JSON.stringify(newGame()))).status).toBe(201);
    const status = await fetch(`http://${base}/internal/games/g1`, { headers: { 'x-internal-token': 'internal' } });
    expect(await status.json()).toEqual({ status: 'live' });
  });

  it('turns away bad, expired, foreign and unknown-game tickets', async () => {
    await post(JSON.stringify(newGame()));
    for (const [t, code] of [
      ['rubbish', 4401],
      [ticket({ exp: 1 }), 4401],
      [ticket({ userId: 'u1' }), 4401],
      [ticket({ seat: 7 }), 4401],
      [ticket({ gameId: 'nope' }), 4404],
    ] as const) {
      const c = await client(t);
      await until(() => c.closeCode === code);
    }
  });

  it('survives garbage, oversized frames and floods', async () => {
    await post(JSON.stringify(newGame()));
    const c = await client();
    for (const junk of ['{', 'null', '7', '[]', '{"t":"zzz"}', '{"t":"cmd","id":9,"cmd":{"type":"TICK"}}']) c.send(junk);
    await until(() => c.messages.some((m) => m.t === 'reject' && m.id === 9 && m.code === 'BAD_COMMAND'));
    c.send({ t: 'ping', ts: 42 });
    await until(() => c.messages.some((m) => m.t === 'pong' && m.ts === 42));

    c.send('x'.repeat(5_000));
    await until(() => c.closeCode === 1009);

    const flooder = await client();
    for (let i = 0; i < 400; i++) flooder.send({ t: 'ping', ts: i });
    await until(() => flooder.closeCode === 1008);
    expect(flooder.messages.filter((m) => m.t === 'pong').length).toBeLessThanOrEqual(21);
    expect((await fetch(`http://${base}/healthz`)).status).toBe(200);
  });

  it('says bye to the socket it replaces', async () => {
    await post(JSON.stringify(newGame()));
    const first = await client();
    await until(() => first.view);
    const second = await client();
    await until(() => first.closeCode === 1000);
    expect(first.messages.at(-1)).toEqual({ t: 'bye', reason: 'replaced' });
    await until(() => second.view);
    second.cmd({ type: 'PASS', seat: 1 });
    await until(() => second.messages.some((m) => m.t === 'update' && m.events.some((e) => e.type === 'SEAT_PASSED' && e.seat === 0)));
  });

  it('tells clients to reconnect on shutdown', async () => {
    await post(JSON.stringify(newGame()));
    const c = await client();
    await until(() => c.view);
    await server.close();
    await until(() => c.closeCode !== null);
    expect(c.messages.at(-1)).toEqual({ t: 'bye', reason: 'restart' });
    server = await startServer({ ...d, ticketSecret: SECRET, internalToken: 'internal' }, 0);
    expect(server.registry.status('g1')).toBe('live');
  });
});

it('drops a client that is not keeping up instead of buffering', () => {
  let sent = 0;
  let terminated = 0;
  const ws = {
    readyState: WebSocket.OPEN,
    bufferedAmount: MAX_BUFFERED_BYTES + 1,
    send: () => sent++,
    terminate: () => terminated++,
  };
  deliver(ws as never, { t: 'bye', reason: 'x' });
  expect([sent, terminated]).toEqual([0, 1]);
});
