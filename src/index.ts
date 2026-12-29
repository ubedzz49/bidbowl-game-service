import { Redis } from 'ioredis';
import { pino } from 'pino';
import { DEFAULT_TIMINGS } from './application/runtime.js';
import { loadConfig } from './config.js';
import { systemClock } from './infra/clock.js';
import { engineAdapter } from './infra/engine.js';
import { RedisSnapshotStore, redisPublisher } from './infra/redis.js';
import { startServer } from './server.js';

const config = loadConfig();
const log = pino({ level: config.logLevel, base: { service: 'game-service' } });
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
redis.on('error', (err) => log.warn({ err: err.message }, 'redis error'));
await new Promise<void>((resolve) => redis.once('ready', () => resolve()));

const server = await startServer(
  {
    engine: engineAdapter(config.rulesMs),
    snapshots: new RedisSnapshotStore(redis),
    publisher: redisPublisher(redis),
    clock: systemClock,
    log,
    timings: DEFAULT_TIMINGS,
    ticketSecret: config.ticketSecret,
    internalToken: config.internalToken,
  },
  config.port,
);

process.on('uncaughtException', (err) => {
  log.fatal({ err }, 'uncaught exception');
  process.exit(1);
});

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'shutting down');
  setTimeout(() => process.exit(1), 10_000).unref();
  await server.close();
  await redis.quit().catch(() => redis.disconnect());
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
