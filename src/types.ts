import type { Server } from 'node:net';

/** A cleanup step. It receives a signal that aborts when its time is up. */
export type HookFn = (signal: AbortSignal) => unknown;

export interface HookOptions {
  /** Max ms for this hook. Defaults to whatever is left of the overall timeout. */
  timeout?: number;
  /** Lower runs first; equal orders run in the order they were added. Defaults to 0. */
  order?: number;
}

export type ShutdownEvent =
  | { type: 'start'; reason: string }
  | { type: 'servers-closed'; durationMs: number }
  | { type: 'hook'; name: string; durationMs: number; error?: unknown }
  | { type: 'timeout'; timeout: number }
  | { type: 'error'; stage: 'beforeShutdown'; error: unknown }
  | { type: 'done'; code: number; durationMs: number };

export interface ShutdownOptions {
  /** HTTP or HTTPS servers to drain, e.g. the return value of `app.listen()`. */
  servers?: Server[];
  /** Signals that start a shutdown, or `false` to only start it by calling `shutdown()`. Defaults to SIGTERM and SIGINT. */
  signals?: NodeJS.Signals[] | false;
  /** Runs first, e.g. to make readiness probes fail. */
  beforeShutdown?: () => unknown;
  /** Ms to wait after `beforeShutdown` before closing servers, so load balancers stop sending traffic. Defaults to 0. */
  delay?: number;
  /** Ms for the whole shutdown before connections are force-closed. Defaults to 30 000. */
  timeout?: number;
  /** Cleanup hooks by name, run after servers close. */
  hooks?: Record<string, HookFn>;
  /** Called with the exit code at the end, or `false` to not exit. Defaults to `process.exit`. */
  exit?: ((code: number) => void) | false;
  /** Called for each step, for logging. */
  onEvent?: (event: ShutdownEvent) => void;
}
