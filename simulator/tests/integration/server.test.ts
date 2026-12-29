import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createSimulatorServer } from '../../src/server.js';

async function listen(server: Server) {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address() as AddressInfo;
  expect(address.address).toBe('127.0.0.1');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  expect(server.listening).toBe(false);
}

describe('loopback simulator server', () => {
  it('serves local routes and cancels a delayed response when the client disconnects', async () => {
    const server = createSimulatorServer(42, vi.fn());
    const origin = await listen(server);
    try {
      for (const [path, status] of [
        ['/healthy?check=1', 200], ['/failure', 500], ['/unavailable', 503], ['/unknown', 404],
      ] as const) {
        const response = await fetch(origin + path);
        expect(response.status).toBe(status);
        await response.text();
      }
      const unsupported = await fetch(`${origin}/healthy`, { method: 'POST' });
      expect(unsupported.status).toBe(404);
      await unsupported.text();
      const slow = await fetch(`${origin}/slow`);
      expect(slow.status).toBe(200);
      await slow.text();

      const received = once(server, 'request');
      const controller = new AbortController();
      const response = fetch(`${origin}/timeout`, { signal: controller.signal });
      const cancelled = expect(response).rejects.toMatchObject({ name: 'AbortError' });
      await received;
      controller.abort();
      await cancelled;
    } finally {
      await close(server);
    }
  });

  it('logs the planned and actual recovery transitions without any requests', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const log = vi.fn();
    const server = createSimulatorServer(42, log);
    try {
      await listen(server);
      expect(log).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'plan', seed: 42, outageAtMs: 5000, recoveryAtMs: 35000 }));

      await vi.advanceTimersByTimeAsync(4999);
      expect(log).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(log).toHaveBeenNthCalledWith(2, expect.objectContaining({ event: 'outage', at: expect.any(String), elapsedMs: 5000 }));
      await vi.advanceTimersByTimeAsync(30000);
      expect(log).toHaveBeenNthCalledWith(3, expect.objectContaining({ event: 'recovery', at: expect.any(String), elapsedMs: 35000 }));
    } finally {
      await close(server);
      vi.useRealTimers();
    }
  });
});
