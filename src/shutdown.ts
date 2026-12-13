import type { Server } from 'node:net';

import { ConnectionTracker } from './connections.js';
import type {
  HookFn,
  HookOptions,
  ShutdownEvent,
  ShutdownOptions,
} from './types.js';

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_SIGNALS: NodeJS.Signals[] = ['SIGTERM', 'SIGINT'];

export class HookTimeoutError extends Error {
  constructor(
    readonly hook: string,
    readonly timeout: number,
  ) {
    super(`hook "${hook}" timed out after ${timeout}ms`);
    this.name = 'HookTimeoutError';
  }
}

export interface Shutdown {
  /** Starts the shutdown, or returns the one already running. Resolves with the exit code. */
  shutdown(reason?: string): Promise<number>;
  addServer(server: Server): void;
  addHook(name: string, fn: HookFn, options?: HookOptions): void;
  readonly shuttingDown: boolean;
  /** Removes the signal listeners. */
  dispose(): void;
}

interface Hook extends HookOptions {
  name: string;
  fn: HookFn;
  index: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sets up a graceful shutdown: on SIGTERM or SIGINT it stops accepting connections, lets
 * in-flight requests finish, runs cleanup hooks in order, then exits.
 *
 * @example
 * const server = app.listen(3000);
 * createShutdown({
 *   servers: [server],
 *   hooks: { db: () => pool.end(), queue: () => worker.close() },
 * });
 */
export const createShutdown = (options: ShutdownOptions = {}): Shutdown => {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  const exit =
    options.exit === undefined ? (code: number) => process.exit(code) : options.exit;
  const emit = (event: ShutdownEvent) => options.onEvent?.(event);
  const trackers: ConnectionTracker[] = [];
  const hooks: Hook[] = [];
  let running: Promise<number> | undefined;

  const addServer = (server: Server) => {
    trackers.push(new ConnectionTracker(server));
  };
  const addHook = (name: string, fn: HookFn, hookOptions: HookOptions = {}) => {
    hooks.push({ name, fn, index: hooks.length, ...hookOptions });
  };
  options.servers?.forEach(addServer);
  Object.entries(options.hooks ?? {}).forEach(([name, fn]) => addHook(name, fn));

  /** Resolves to `ok`, `failed`, or `budget` when the hook used up the overall time. */
  const runHook = async (
    hook: Hook,
    budget: number,
  ): Promise<'ok' | 'failed' | 'budget'> => {
    const limit = Math.max(0, Math.min(hook.timeout ?? budget, budget));
    const capped = hook.timeout === undefined || hook.timeout >= budget;
    const controller = new AbortController();
    const start = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => hook.fn(controller.signal)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new HookTimeoutError(hook.name, limit);
            controller.abort(error);
            reject(error);
          }, limit);
        }),
      ]);
      emit({
        type: 'hook',
        name: hook.name,
        durationMs: Math.round(performance.now() - start),
      });
      return 'ok';
    } catch (error) {
      emit({
        type: 'hook',
        name: hook.name,
        durationMs: Math.round(performance.now() - start),
        error,
      });
      return capped && error instanceof HookTimeoutError ? 'budget' : 'failed';
    } finally {
      clearTimeout(timer);
    }
  };

  const run = async (reason: string): Promise<number> => {
    const start = performance.now();
    const deadline = start + timeout;
    const left = () => deadline - performance.now();
    emit({ type: 'start', reason });

    let timedOut = false;
    let overall: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<'timeout'>((resolve) => {
      overall = setTimeout(() => {
        timedOut = true;
        resolve('timeout');
      }, timeout);
    });

    const steps = async () => {
      try {
        await options.beforeShutdown?.();
      } catch (error) {
        emit({ type: 'error', stage: 'beforeShutdown', error });
      }
      if (options.delay) await sleep(Math.min(options.delay, Math.max(0, left())));

      const closing = performance.now();
      await Promise.all(trackers.map((t) => t.drain()));
      emit({
        type: 'servers-closed',
        durationMs: Math.round(performance.now() - closing),
      });

      let ok = true;
      const ordered = [...hooks].sort(
        (a, b) => (a.order ?? 0) - (b.order ?? 0) || a.index - b.index,
      );
      for (const hook of ordered) {
        if (timedOut) break;
        const result = await runHook(hook, left());
        if (result === 'budget') return 'timeout' as const;
        ok = result === 'ok' && ok;
      }
      return ok;
    };

    const outcome = await Promise.race([steps(), expired]);
    clearTimeout(overall);
    let code: number;
    if (outcome === 'timeout') {
      emit({ type: 'timeout', timeout });
      trackers.forEach((t) => t.destroyAll());
      code = 1;
    } else {
      code = outcome ? 0 : 1;
    }
    emit({ type: 'done', code, durationMs: Math.round(performance.now() - start) });
    if (exit) exit(code);
    return code;
  };

  const shutdown = (reason = 'manual') => {
    running ??= run(reason);
    return running;
  };

  const signals =
    options.signals === false ? [] : (options.signals ?? DEFAULT_SIGNALS);
  const onSignal = (signal: NodeJS.Signals) => {
    if (running) {
      // a second signal means "stop waiting"
      trackers.forEach((t) => t.destroyAll());
      if (exit) exit(1);
      return;
    }
    void shutdown(signal);
  };
  // bound per signal: listeners only get the name for real OS signals, not process.emit
  const listeners = signals.map(
    (signal) => [signal, () => onSignal(signal)] as const,
  );
  listeners.forEach(([signal, listener]) => process.on(signal, listener));

  return {
    shutdown,
    addServer,
    addHook,
    get shuttingDown() {
      return running !== undefined;
    },
    dispose() {
      listeners.forEach(([signal, listener]) => process.off(signal, listener));
    },
  };
};
