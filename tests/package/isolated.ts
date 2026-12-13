import { createServer } from 'node:http';

import {
  createShutdown,
  HookTimeoutError,
  type ShutdownEvent,
} from '@the-node-forge/graceful-shutdown';

const server = createServer((_req, res) => res.end('ok')).listen(0);

const shutdown = createShutdown({
  servers: [server],
  delay: 5000,
  timeout: 20_000,
  beforeShutdown: () => undefined,
  hooks: { db: async (signal: AbortSignal) => signal.aborted },
  onEvent: (event: ShutdownEvent) => {
    if (event.type === 'hook' && event.error instanceof HookTimeoutError)
      console.log(event.name);
  },
});
shutdown.addHook('queue', () => undefined, { order: -1, timeout: 1000 });
export const code: Promise<number> = shutdown.shutdown('manual');
