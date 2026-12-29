import type { Redis } from 'ioredis';
import type { EventPublisher, SnapshotStore } from '../application/ports.js';
import type { Snapshot } from '../domain/snapshot.js';

const PREFIX = 'bidbowl:game:';
const TTL_SECONDS = 2 * 60 * 60;
export const EVENT_STREAM = 'bidbowl:events';

export class RedisSnapshotStore implements SnapshotStore {
  constructor(private readonly redis: Redis) {}

  async save(snapshot: Snapshot): Promise<void> {
    await this.redis.set(PREFIX + snapshot.gameId, JSON.stringify(snapshot), 'EX', TTL_SECONDS);
  }

  async load(gameId: string): Promise<Snapshot | null> {
    const raw = await this.redis.get(PREFIX + gameId);
    return raw === null ? null : (JSON.parse(raw) as Snapshot);
  }

  async list(): Promise<Snapshot[]> {
    const found = new Map<string, Snapshot>();
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', `${PREFIX}*`, 'COUNT', 100);
      cursor = next;
      for (const key of keys) {
        const snapshot = await this.load(key.slice(PREFIX.length)).catch(() => null);
        if (snapshot) found.set(snapshot.gameId, snapshot);
      }
    } while (cursor !== '0');
    return [...found.values()];
  }

  async delete(gameId: string): Promise<void> {
    await this.redis.del(PREFIX + gameId);
  }

  async ping(): Promise<void> {
    await this.redis.ping();
  }
}

export function redisPublisher(redis: Redis): EventPublisher {
  return {
    publish: async (event) => {
      await redis.xadd(EVENT_STREAM, 'MAXLEN', '~', 10_000, '*', 'data', JSON.stringify(event));
    },
  };
}
