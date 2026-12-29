import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RuntimeRegistry } from './application/registry.js';
import type { RuntimeDeps } from './application/runtime.js';
import { requestHandler } from './http/routes.js';
import { attachSockets } from './ws/socket.js';

export interface ServerDeps extends RuntimeDeps {
  ticketSecret: string;
  internalToken: string;
}

export async function startServer(deps: ServerDeps, port: number) {
  const registry = new RuntimeRegistry(deps);
  // resume before listening, so nobody is told a live game is gone
  const resumed = await registry.resume();
  const server = createServer(
    requestHandler({ registry, snapshots: deps.snapshots, internalToken: deps.internalToken, log: deps.log }),
  );
  const sockets = attachSockets(server, {
    registry,
    ticketSecret: deps.ticketSecret,
    log: deps.log,
    now: () => deps.clock.now(),
  });
  await new Promise<void>((resolve) => server.listen(port, '0.0.0.0', resolve));
  deps.log.info({ resumed }, 'listening');

  return {
    registry,
    port: (server.address() as AddressInfo).port,
    async close(): Promise<void> {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      await registry.stop();
      sockets.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
