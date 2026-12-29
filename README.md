# bidbowl-game-service

Runs live Bid & Bowl games over WebSockets using `@bidbowl/engine`. The protocol is defined in `CONTRACT.md` in the docs repo.

## Run

The engine must be checked out next to this folder and built (`cd ../engine && npm ci`).

```sh
npm ci
REDIS_URL=redis://127.0.0.1:6379 TICKET_SECRET=dev INTERNAL_TOKEN=dev npm run dev
```

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 4002 | HTTP and WebSocket port |
| `LOG_LEVEL` | info | pino level |
| `REDIS_URL` | required | snapshots and the result stream |
| `TICKET_SECRET` | required | verifies game tickets |
| `INTERNAL_TOKEN` | required | guards `/internal/*` |
| `RULES_MS_JSON` | empty | partial `rules.ms`, for fast test games, e.g. `{"ball":500}` |

## Test

```sh
npm test                                              # includes a full four player game over sockets
TEST_REDIS_URL=redis://127.0.0.1:6379 npm test        # also plays one through Redis, which is FLUSHED first
npm run typecheck && npm run build
docker build --build-context engine=../engine .
```

## Layout

- `src/domain`: ticket check, command allow list, rate limit, snapshot and result shapes.
- `src/application`: `GameRuntime` (one per game), `RuntimeRegistry`, `ConnectionRegistry`, ports.
- `src/infra`: engine adapter, Redis snapshot store and event publisher, clock.
- `src/http`, `src/ws`: internal API, health checks and the socket protocol.

## Operating notes

- Run one instance. A game lives in the memory of the process that created it, so a second instance would need routing by `gameId`.
- On boot, saved games are resumed and their deadlines moved forward by the time the service was down.
- A finished game can be read for five minutes. An abandoned one is removed as soon as its event is published.
- Result events can be delivered twice if the process dies right after publishing, so consumers must be idempotent on `gameId`.
