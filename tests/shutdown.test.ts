import {
  createShutdown,
  HookTimeoutError,
  type ShutdownEvent,
} from '../src/index.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const setup = (options: Parameters<typeof createShutdown>[0] = {}) => {
  const events: ShutdownEvent[] = [];
  const exit = jest.fn();
  const s = createShutdown({
    signals: false,
    exit,
    onEvent: (e) => events.push(e),
    ...options,
  });
  return { s, events, exit, types: () => events.map((e) => e.type) };
};

describe('hooks', () => {
  it('runs hooks in the order they were added and exits 0', async () => {
    const calls: string[] = [];
    const { s, exit } = setup({
      hooks: { a: () => calls.push('a'), b: async () => calls.push('b') },
    });
    s.addHook('c', () => calls.push('c'));
    expect(await s.shutdown()).toBe(0);
    expect(calls).toEqual(['a', 'b', 'c']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('sorts by order, keeping insertion order for ties', async () => {
    const calls: string[] = [];
    const { s } = setup();
    s.addHook('db', () => calls.push('db'), { order: 10 });
    s.addHook('queue', () => calls.push('queue'), { order: 1 });
    s.addHook('cache', () => calls.push('cache'), { order: 10 });
    s.addHook('metrics', () => calls.push('metrics'));
    await s.shutdown();
    expect(calls).toEqual(['metrics', 'queue', 'db', 'cache']);
  });

  it('keeps going after a failing hook and exits 1', async () => {
    const calls: string[] = [];
    const boom = new Error('boom');
    const { s, events, exit } = setup({
      hooks: {
        a: () => {
          throw boom;
        },
        b: () => calls.push('b'),
      },
    });
    expect(await s.shutdown()).toBe(1);
    expect(calls).toEqual(['b']);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'hook', name: 'a', error: boom }),
    );
    expect(events).toContainEqual({
      type: 'hook',
      name: 'b',
      durationMs: expect.any(Number),
    });
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('times out a slow hook, aborts its signal and moves on', async () => {
    let signal: AbortSignal | undefined;
    const calls: string[] = [];
    const { s, events } = setup();
    s.addHook(
      'slow',
      (sig) => {
        signal = sig;
        return sleep(1000);
      },
      { timeout: 30 },
    );
    s.addHook('next', () => calls.push('next'));
    expect(await s.shutdown()).toBe(1);
    expect(signal?.aborted).toBe(true);
    const event = events.find((e) => e.type === 'hook' && e.name === 'slow') as {
      error: unknown;
    };
    expect(event.error).toBeInstanceOf(HookTimeoutError);
    expect(event.error).toMatchObject({ hook: 'slow', timeout: 30 });
    expect(calls).toEqual(['next']);
  });

  it('limits a hook to what is left of the overall timeout', async () => {
    const { s, events } = setup({ timeout: 100 });
    s.addHook('wait', () => sleep(30));
    s.addHook('greedy', () => sleep(1000), { timeout: 5000 });
    await s.shutdown();
    const greedy = events.find((e) => e.type === 'hook' && e.name === 'greedy') as {
      error: HookTimeoutError;
    };
    expect(greedy?.error?.timeout ?? 0).toBeLessThanOrEqual(100);
  });

  it('accepts sync hooks and hooks returning plain values', async () => {
    const { s } = setup({ hooks: { a: () => 1, b: () => undefined } });
    expect(await s.shutdown()).toBe(0);
  });
});

describe('overall timeout', () => {
  it('gives up, reports a timeout, exits 1 and skips the remaining hooks', async () => {
    const calls: string[] = [];
    const { s, types, exit } = setup({ timeout: 60 });
    s.addHook('stuck', () => new Promise(() => undefined), { timeout: 10_000 });
    s.addHook('after', () => calls.push('after'));
    const start = performance.now();
    expect(await s.shutdown()).toBe(1);
    expect(performance.now() - start).toBeLessThan(400);
    expect(types()).toContain('timeout');
    expect(exit).toHaveBeenCalledWith(1);
    await sleep(100);
    expect(calls).toEqual([]);
  });
});

describe('sequence', () => {
  it('runs beforeShutdown, waits for delay, then closes servers and runs hooks', async () => {
    const order: string[] = [];
    const { s, types } = setup({
      delay: 60,
      beforeShutdown: () => order.push('before'),
      hooks: { db: () => order.push('db') },
    });
    const start = performance.now();
    await s.shutdown('deploy');
    expect(performance.now() - start).toBeGreaterThanOrEqual(55);
    expect(order).toEqual(['before', 'db']);
    expect(types()).toEqual(['start', 'servers-closed', 'hook', 'done']);
  });

  it('keeps going when beforeShutdown throws', async () => {
    const boom = new Error('not ready');
    const { s, events } = setup({
      beforeShutdown: async () => {
        throw boom;
      },
    });
    expect(await s.shutdown()).toBe(0);
    expect(events).toContainEqual({
      type: 'error',
      stage: 'beforeShutdown',
      error: boom,
    });
  });

  it('does not let delay run past the overall timeout', async () => {
    const { s } = setup({ delay: 5000, timeout: 80 });
    const start = performance.now();
    await s.shutdown();
    expect(performance.now() - start).toBeLessThan(400);
  });

  it('reports the reason and duration', async () => {
    const { s, events } = setup();
    await s.shutdown('maintenance');
    expect(events[0]).toEqual({ type: 'start', reason: 'maintenance' });
    expect(events.at(-1)).toEqual({
      type: 'done',
      code: 0,
      durationMs: expect.any(Number),
    });
    const other = setup();
    await other.s.shutdown();
    expect(other.events[0]).toEqual({ type: 'start', reason: 'manual' });
  });

  it('only runs once, even when called again', async () => {
    const hook = jest.fn(() => sleep(20));
    const { s, exit } = setup({ hooks: { hook } });
    expect(s.shuttingDown).toBe(false);
    const first = s.shutdown();
    expect(s.shuttingDown).toBe(true);
    expect(s.shutdown()).toBe(first);
    await first;
    expect(hook).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('does not exit when exit is false', async () => {
    const spy = jest
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    const s = createShutdown({ signals: false, exit: false });
    expect(await s.shutdown()).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('calls process.exit by default', async () => {
    const spy = jest
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    await createShutdown({ signals: false }).shutdown();
    expect(spy).toHaveBeenCalledWith(0);
    spy.mockRestore();
  });

  it('works without any options', async () => {
    const spy = jest
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    const s = createShutdown();
    expect(await s.shutdown()).toBe(0);
    s.dispose();
    spy.mockRestore();
  });
});

describe('signals', () => {
  it('starts on SIGTERM and SIGINT by default', async () => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const exit = jest.fn();
      const events: ShutdownEvent[] = [];
      const s = createShutdown({ exit, onEvent: (e) => events.push(e) });
      process.emit(signal);
      await sleep(20);
      expect(events[0]).toEqual({ type: 'start', reason: signal });
      expect(exit).toHaveBeenCalledWith(0);
      s.dispose();
    }
  });

  it('listens to custom signals only', async () => {
    const exit = jest.fn();
    const before = process.listenerCount('SIGTERM');
    const s = createShutdown({ exit, signals: ['SIGUSR2'] });
    expect(process.listenerCount('SIGTERM')).toBe(before);
    process.emit('SIGUSR2');
    await sleep(20);
    expect(exit).toHaveBeenCalledWith(0);
    s.dispose();
  });

  it('adds no listeners with signals: false', () => {
    const before = process.listenerCount('SIGTERM');
    createShutdown({ signals: false, exit: false });
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('removes listeners on dispose', () => {
    const before = process.listenerCount('SIGTERM');
    const s = createShutdown({ exit: false });
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    s.dispose();
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('exits 1 at once on a second signal', async () => {
    const exit = jest.fn();
    const s = createShutdown({ exit, hooks: { slow: () => sleep(300) } });
    process.emit('SIGTERM');
    await sleep(20);
    process.emit('SIGTERM');
    expect(exit).toHaveBeenCalledWith(1);
    await sleep(350);
    s.dispose();
  });

  it('does not exit on a second signal when exit is false', async () => {
    const s = createShutdown({ exit: false, hooks: { slow: () => sleep(50) } });
    process.emit('SIGINT');
    process.emit('SIGINT');
    await sleep(80);
    s.dispose();
    expect(s.shuttingDown).toBe(true);
  });
});
