import type { Rules } from '@bidbowl/engine';

const MS_KEYS = [
  'lotOpen',
  'lotBid',
  'lotResult',
  'lineup',
  'toss',
  'pick',
  'ball',
  'ballAnim',
  'overBreak',
  'inningsBreak',
  'matchResult',
];

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function parseRulesMs(raw: string | undefined): Partial<Rules['ms']> {
  if (!raw) return {};
  const value = JSON.parse(raw) as Record<string, unknown>;
  for (const [key, ms] of Object.entries(value)) {
    if (!MS_KEYS.includes(key) || typeof ms !== 'number' || !(ms > 0)) {
      throw new Error(`RULES_MS_JSON has a bad entry: ${key}`);
    }
  }
  return value as Partial<Rules['ms']>;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    port: Number(env.PORT || 4002),
    logLevel: env.LOG_LEVEL || 'info',
    redisUrl: required(env, 'REDIS_URL'),
    ticketSecret: required(env, 'TICKET_SECRET'),
    internalToken: required(env, 'INTERNAL_TOKEN'),
    rulesMs: parseRulesMs(env.RULES_MS_JSON),
  };
}
