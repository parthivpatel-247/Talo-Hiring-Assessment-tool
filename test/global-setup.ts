import http from 'node:http';

// Runs once in the main vitest (Node) process, before the Workers runtime starts.
//
// Why: the runtime that @cloudflare/vitest-pool-workers 0.8 bundles (miniflare 4.20250508)
// starts its "loopback" server (the Node side that saves and restores each test's
// database) with Node's default 5-second keep-alive. A test that runs longer than about
// 5 s leaves that connection idle, Node closes it, and the runtime can reuse it at the
// same moment to restore storage: the test fails with "Network connection lost", and the
// database is not reset for the rest of that file ("table candidates already exists").
// Newer miniflare turns the timeout off (`server.keepAliveTimeout = 0`); this does the
// same for servers created in this process. Tests only; the Worker is untouched.
// Remove when the tests move to vitest 4 and @cloudflare/vitest-plugin.
export default function setup(): void {
  const create = http.createServer;
  (http as { createServer: typeof http.createServer }).createServer = function (...args: unknown[]) {
    const server = (create as (...a: unknown[]) => http.Server).apply(http, args);
    server.keepAliveTimeout = 0;
    return server;
  } as typeof http.createServer;
}
