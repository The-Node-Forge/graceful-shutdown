import { createServer, request, Agent, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import express from 'express';
import Fastify from 'fastify';
import Koa from 'koa';

import { createShutdown, type ShutdownEvent } from '../src/index.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const listen = async (server: Server) => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
};

const get = (port: number, path = '/', agent?: Agent) =>
  new Promise<{ status?: number; body: string; connection?: string }>(
    (resolve, reject) => {
      request({ host: '127.0.0.1', port, path, agent }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            body,
            connection: res.headers.connection,
          }),
        );
      })
        .on('error', reject)
        .end();
    },
  );

const slowServer = (ms: number) =>
  createServer((req, res) => {
    const wait = req.url === '/slow' ? ms : 0;
    setTimeout(() => res.end(`done ${req.url}`), wait).unref();
  });

const start = (
  server: Server,
  options: Parameters<typeof createShutdown>[0] = {},
) => {
  const events: ShutdownEvent[] = [];
  const exit = jest.fn();
  const s = createShutdown({
    servers: [server],
    signals: false,
    exit,
    onEvent: (e) => events.push(e),
    ...options,
  });
  return { s, events, exit };
};

describe('draining a real server', () => {
  it('lets an in-flight request finish before closing', async () => {
    const server = slowServer(200);
    const port = await listen(server);
    const { s } = start(server);
    const pending = get(port, '/slow');
    await sleep(50);
    const code = s.shutdown();
    expect(await pending).toMatchObject({ status: 200, body: 'done /slow' });
    expect(await code).toBe(0);
    expect(server.listening).toBe(false);
  });

  it('refuses new connections once shutdown starts', async () => {
    const server = slowServer(200);
    const port = await listen(server);
    const { s } = start(server);
    const pending = get(port, '/slow');
    await sleep(30);
    const done = s.shutdown();
    await sleep(20);
    await expect(get(port, '/new')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    await pending;
    await done;
  });

  it('closes idle keep-alive connections right away', async () => {
    const server = slowServer(0);
    server.keepAliveTimeout = 30_000;
    const port = await listen(server);
    const { s } = start(server);
    const agent = new Agent({ keepAlive: true });
    await get(port, '/', agent);
    const begin = performance.now();
    expect(await s.shutdown()).toBe(0);
    expect(performance.now() - begin).toBeLessThan(1000);
    agent.destroy();
  });

  it('closes a busy keep-alive connection after its response', async () => {
    const server = slowServer(150);
    server.keepAliveTimeout = 30_000;
    const port = await listen(server);
    const { s } = start(server);
    const agent = new Agent({ keepAlive: true });
    await get(port, '/', agent);
    const pending = get(port, '/slow', agent);
    await sleep(30);
    const begin = performance.now();
    const code = s.shutdown();
    expect((await pending).body).toBe('done /slow');
    expect(await code).toBe(0);
    expect(performance.now() - begin).toBeLessThan(1000);
    agent.destroy();
  });

  it('asks requests that arrive while draining to close the connection', async () => {
    const server = slowServer(150);
    const port = await listen(server);
    const { s } = start(server);
    const socket = connect(port, '127.0.0.1');
    let raw = '';
    socket.on('data', (c) => (raw += c));
    await new Promise((r) => socket.once('connect', r));
    socket.write('GET /slow HTTP/1.1\r\nHost: x\r\n\r\n');
    await sleep(30);
    const code = s.shutdown();
    await sleep(20);
    socket.write('GET /second HTTP/1.1\r\nHost: x\r\n\r\n');
    await new Promise((r) => socket.once('close', r));
    expect(await code).toBe(0);
    expect(raw).toContain('done /slow');
    expect(raw).toContain('done /second');
    const second = raw.slice(raw.lastIndexOf('HTTP/1.1'));
    expect(second.toLowerCase()).toContain('connection: close');
  });

  it('force-closes connections when the timeout hits', async () => {
    const server = createServer(() => undefined);
    const port = await listen(server);
    const { s, events, exit } = start(server, { timeout: 150 });
    const pending = get(port, '/hang').catch((e: NodeJS.ErrnoException) => e.code);
    await sleep(30);
    const begin = performance.now();
    expect(await s.shutdown()).toBe(1);
    expect(performance.now() - begin).toBeLessThan(600);
    expect(await pending).toBe('ECONNRESET');
    expect(events.map((e) => e.type)).toContain('timeout');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('runs hooks after the servers have closed', async () => {
    const server = slowServer(100);
    const port = await listen(server);
    let listeningDuringHook: boolean | undefined;
    const { s, events } = start(server, {
      hooks: {
        db: () => {
          listeningDuringHook = server.listening;
        },
      },
    });
    const pending = get(port, '/slow');
    await sleep(20);
    await s.shutdown();
    await pending;
    expect(listeningDuringHook).toBe(false);
    expect(events.map((e) => e.type)).toEqual([
      'start',
      'servers-closed',
      'hook',
      'done',
    ]);
  });

  it('drains several servers, including ones added later', async () => {
    const a = slowServer(100);
    const b = slowServer(100);
    const [pa, pb] = [await listen(a), await listen(b)];
    const { s } = start(a);
    s.addServer(b);
    const reqs = [get(pa, '/slow'), get(pb, '/slow')];
    await sleep(20);
    await s.shutdown();
    expect((await Promise.all(reqs)).map((r) => r.body)).toEqual([
      'done /slow',
      'done /slow',
    ]);
    expect([a.listening, b.listening]).toEqual([false, false]);
  });

  it('handles a server that never started listening', async () => {
    const { s } = start(createServer());
    expect(await s.shutdown()).toBe(0);
  });

  it('closes keep-alive connections opened before the server was added', async () => {
    const server = slowServer(0);
    server.keepAliveTimeout = 30_000;
    const port = await listen(server);
    const agent = new Agent({ keepAlive: true });
    await get(port, '/', agent);
    const { s } = start(server);
    const begin = performance.now();
    expect(await s.shutdown()).toBe(0);
    expect(performance.now() - begin).toBeLessThan(1000);
    agent.destroy();
  });

  it('force-closes on a second signal', async () => {
    const server = createServer(() => undefined);
    const port = await listen(server);
    const exit = jest.fn();
    const s = createShutdown({ servers: [server], exit, timeout: 10_000 });
    const pending = get(port, '/hang').catch((e: NodeJS.ErrnoException) => e.code);
    await sleep(30);
    process.emit('SIGTERM');
    await sleep(30);
    process.emit('SIGTERM');
    expect(await pending).toBe('ECONNRESET');
    expect(exit).toHaveBeenCalledWith(1);
    s.dispose();
    server.closeAllConnections();
  });
});

describe('frameworks', () => {
  it('drains an express server', async () => {
    const app = express();
    app.get('/slow', (_req, res) => {
      setTimeout(() => res.send('express done'), 100);
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as AddressInfo;
    const { s } = start(server);
    const pending = get(port, '/slow');
    await sleep(20);
    expect(await s.shutdown()).toBe(0);
    expect((await pending).body).toBe('express done');
  });

  it('drains a koa server', async () => {
    const app = new Koa();
    app.use(async (ctx) => {
      await sleep(100);
      ctx.body = 'koa done';
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as AddressInfo;
    const { s } = start(server);
    const pending = get(port, '/');
    await sleep(20);
    expect(await s.shutdown()).toBe(0);
    expect((await pending).body).toBe('koa done');
  });

  it('drains fastify through its server and closes it in a hook', async () => {
    const app = Fastify();
    app.get('/slow', async () => {
      await sleep(100);
      return 'fastify done';
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const { s } = start(app.server, { hooks: { fastify: () => app.close() } });
    const pending = get(port, '/slow');
    await sleep(20);
    expect(await s.shutdown()).toBe(0);
    expect((await pending).body).toBe('fastify done');
  });
});
