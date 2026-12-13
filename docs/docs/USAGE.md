---
title: Usage
description: Examples.
sidebar_position: 3
---

### Basic

```ts
import { createShutdown } from '@the-node-forge/graceful-shutdown';

const server = app.listen(3000);

createShutdown({
  servers: [server],
  hooks: { db: () => pool.end() },
});
```

### With readiness and a load balancer delay

```ts
createShutdown({
  servers: [server],
  beforeShutdown: () => health.markShuttingDown(),
  delay: 5000,
  timeout: 20_000,
  hooks: { db: () => pool.end() },
});
```

### Ordered hooks

```ts
const shutdown = createShutdown({ servers: [server] });
shutdown.addHook('queue', () => worker.close(), { order: -1 });
shutdown.addHook('db', () => pool.end(), { timeout: 5000 });
```

### Fastify

```ts
await app.listen({ port: 3000 });
createShutdown({ servers: [app.server], hooks: { fastify: () => app.close() } });
```
