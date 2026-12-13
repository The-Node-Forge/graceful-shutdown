---
title: API Reference
description: Options, methods and events.
sidebar_position: 4
---

### `createShutdown(options)`

| Option           | Default                 | Description                                           |
| ---------------- | ----------------------- | ----------------------------------------------------- |
| `servers`        | `[]`                    | HTTP or HTTPS servers to drain.                       |
| `hooks`          | `{}`                    | Cleanup functions by name.                            |
| `beforeShutdown` |                         | Runs first.                                           |
| `delay`          | `0`                     | Ms to wait before closing servers.                    |
| `timeout`        | `30000`                 | Ms before connections are force-closed (exit code 1). |
| `signals`        | `['SIGTERM', 'SIGINT']` | Signals that start a shutdown, or `false`.            |
| `exit`           | `process.exit`          | Called with the exit code, or `false`.                |
| `onEvent`        |                         | Called for each step.                                 |

Returns `shutdown(reason?)`, `addServer(server)`,
`addHook(name, fn, { order, timeout })`, `shuttingDown` and `dispose()`.

### Events

`start`, `error`, `servers-closed`, `hook`, `timeout`, `done`.

### Exit codes

- `0`: everything closed and every hook succeeded
- `1`: a hook failed or timed out, the overall timeout was hit, or a second signal
  arrived
