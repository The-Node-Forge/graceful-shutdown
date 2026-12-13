<div align="center">

# graceful-shutdown

[![npm](https://img.shields.io/npm/v/@the-node-forge/graceful-shutdown.svg)](https://www.npmjs.com/package/@the-node-forge/graceful-shutdown)
[![CI](https://github.com/The-Node-Forge/graceful-shutdown/actions/workflows/ci.yaml/badge.svg)](https://github.com/The-Node-Forge/graceful-shutdown/actions/workflows/ci.yaml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

[Documentation](https://the-node-forge.github.io/graceful-shutdown/)

</div>

Shut Node servers down without dropping requests. On `SIGTERM` or `SIGINT` it stops
accepting connections, lets in-flight requests finish, runs your cleanup hooks in
order, then exits. If anything hangs, a timeout force-closes what's left so the
process never gets stuck.

- **Zero dependencies**, ESM and CommonJS, full TypeScript types
- Works with Node `http` / `https`, Express, Koa and Fastify
- Idle keep-alive connections close at once; busy ones close after their response
- Ordered cleanup hooks with per-hook timeouts and an `AbortSignal`
- Optional delay so load balancers stop routing to the instance first
- A second signal forces an immediate exit

## Installation

```sh
npm install @the-node-forge/graceful-shutdown
```

Requires Node.js 22 or later.

## Usage

```ts
import express from 'express';
import { createShutdown } from '@the-node-forge/graceful-shutdown';

const app = express();
const server = app.listen(3000);

createShutdown({
  servers: [server],
  hooks: {
    queue: () => worker.close(),
    db: () => pool.end(),
  },
});
```

When the process receives `SIGTERM` (Docker, Kubernetes, systemd, Heroku and most
platforms send it before stopping a container) or `SIGINT` (Ctrl+C):

1. `beforeShutdown` runs, e.g. to make readiness probes fail.
2. It waits `delay` ms, so load balancers notice and stop sending traffic.
3. The servers stop accepting connections. Idle keep-alive connections close at once.
   Requests already in progress finish, then their connections close.
4. Hooks run one at a time, in order, each with its own timeout.
5. The process exits with `0`, or `1` if a hook failed or the overall `timeout` was
   hit.

## Options

| Option           | Default                 | Description                                                                   |
| ---------------- | ----------------------- | ----------------------------------------------------------------------------- |
| `servers`        | `[]`                    | HTTP or HTTPS servers to drain.                                               |
| `hooks`          | `{}`                    | Cleanup functions by name, run after the servers close.                       |
| `beforeShutdown` |                         | Runs first. Errors are reported and shutdown continues.                       |
| `delay`          | `0`                     | Ms to wait after `beforeShutdown` before closing servers.                     |
| `timeout`        | `30000`                 | Ms for the whole shutdown before connections are force-closed and it exits 1. |
| `signals`        | `['SIGTERM', 'SIGINT']` | Signals that start a shutdown, or `false` to only start it yourself.          |
| `exit`           | `process.exit`          | Called with the exit code, or `false` to not exit.                            |
| `onEvent`        |                         | Called at each step, for logging.                                             |

## Hooks

Hooks run after the servers have closed, so nothing new can reach your database while
it's being shut down. Add them up front or later:

```ts
const shutdown = createShutdown({ servers: [server] });

shutdown.addHook('db', () => pool.end(), { timeout: 5000 });
shutdown.addHook('flush-logs', () => logger.flush(), { order: 100 });
shutdown.addHook('queue', (signal) => worker.close({ signal }), { order: -1 });
```

- Hooks run in `order` (lower first, default `0`), then in the order they were added.
- Each hook gets an `AbortSignal` that aborts when its `timeout` is up. Without a
  `timeout`, a hook can use whatever is left of the overall `timeout`.
- A failing or timed-out hook is reported and the next one still runs; the exit code
  becomes `1`. If a hook uses up the overall `timeout`, the remaining hooks are
  skipped.

## With health checks

Make readiness fail before draining, so traffic moves elsewhere first. With
[health-check](https://www.npmjs.com/package/@the-node-forge/health-check):

```ts
import { createHealthCheck } from '@the-node-forge/health-check';
import { createShutdown } from '@the-node-forge/graceful-shutdown';

const health = createHealthCheck({ checks: { db: () => pool.query('select 1') } });

createShutdown({
  servers: [server],
  beforeShutdown: () => health.markShuttingDown(),
  delay: 5000,
  hooks: { db: () => pool.end() },
});
```

On Kubernetes, keep `delay + timeout` below the pod's `terminationGracePeriodSeconds`
(30 seconds by default).

## Frameworks

```ts
// express and koa: app.listen() returns the server
const server = app.listen(3000);
createShutdown({ servers: [server] });

// fastify: drain app.server, then let fastify run its own onClose hooks
await app.listen({ port: 3000 });
createShutdown({ servers: [app.server], hooks: { fastify: () => app.close() } });
```

## Logging

```ts
createShutdown({
  servers: [server],
  onEvent: (event) => logger.info(event, `shutdown: ${event.type}`),
});
```

Events, in order: `start` (with the signal or reason), `error` (if `beforeShutdown`
throws), `servers-closed`, one `hook` per hook (with `error` if it failed), `timeout`
(if the overall timeout hit) and `done` (with the exit code and duration).

## API

- `createShutdown(options)` returns
  `{ shutdown, addServer, addHook, shuttingDown, dispose }`
- `shutdown(reason?)` starts the shutdown yourself and resolves with the exit code.
  Calling it again returns the same promise.
- `dispose()` removes the signal listeners, e.g. in tests.

## License

MIT
