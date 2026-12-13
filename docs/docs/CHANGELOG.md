---
title: Changelog
description: A detailed changelog.
sidebar_position: 5
---

### v0.1.0 - 2026-12-13

- Initial release: `createShutdown`
- Drains HTTP servers, keeping in-flight requests and closing idle keep-alive
  connections
- Ordered hooks with timeouts, `beforeShutdown`, `delay`, overall timeout and
  second-signal force exit
