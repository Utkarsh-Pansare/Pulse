import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ProbeError, probeOnce } from '../../src/modules/checks/probe.js';
import { parseTargetPolicy } from '../../src/modules/monitors/target.js';

describe('probe against a controlled loopback server', () => {
  let server: Server;
  let origin: string;
  let policy: ReturnType<typeof parseTargetPolicy>;
  let bodySent = false;
  let peakBatch = 0;
  let activeBatch = 0;
  const hits = new Map<string, number>();
  const timers = new Set<NodeJS.Timeout>();

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = request.url?.split('?', 1)[0] ?? '';
      hits.set(path, (hits.get(path) ?? 0) + 1);
      const status = path === '/failure' ? 500 : path === '/unavailable' ? 503 : path === '/redirect' ? 302 : 200;
      if (path === '/redirect') response.setHeader('Location', '/redirect-target');
      const delay = path === '/slow' ? 900 :
        ['/timeout', '/cancel', '/delayed-body'].includes(path) ? 3000 : path === '/batch' ? 120 : 0;
      if (path === '/delayed-body') response.writeHead(200).flushHeaders();
      if (path === '/batch') {
        activeBatch++;
        peakBatch = Math.max(peakBatch, activeBatch);
        response.once('close', () => { activeBatch--; });
      }

      const send = () => {
        if (path === '/delayed-body') bodySent = true;
        else response.writeHead(status);
        response.end('simulated response');
      };
      if (delay === 0) {
        send();
      } else {
        const timer = setTimeout(() => {
          timers.delete(timer);
          send();
        }, delay);
        timers.add(timer);
        response.once('close', () => {
          clearTimeout(timer);
          timers.delete(timer);
        });
      }
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    policy = parseTargetPolicy('', origin, false);
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    expect(server.listening).toBe(false);
    expect(timers.size).toBe(0);
  });

  const probe = (path: string, signal?: AbortSignal) => probeOnce(origin + path, 500, policy, signal);

  it('classifies prompt and slow headers at a 500 ms threshold', async () => {
    await expect(probe('/healthy')).resolves.toMatchObject({ outcome: 'HEALTHY', httpStatus: 200, errorKind: null });
    await expect(probe('/slow')).resolves.toMatchObject({ outcome: 'DEGRADED', httpStatus: 200, errorKind: null });
  });

  it('returns both failure statuses and leaves a redirect unfollowed', async () => {
    await expect(probe('/failure')).resolves.toMatchObject({ outcome: 'FAILED', httpStatus: 500, errorKind: 'HTTP_STATUS' });
    await expect(probe('/unavailable')).resolves.toMatchObject({ outcome: 'FAILED', httpStatus: 503, errorKind: 'HTTP_STATUS' });
    await expect(probe('/redirect')).resolves.toMatchObject({ outcome: 'FAILED', httpStatus: 302, errorKind: 'HTTP_STATUS' });
    expect(hits.get('/redirect')).toBe(1);
    expect(hits.has('/redirect-target')).toBe(false);
  });

  it('finishes at fast headers and releases the connection before the body is sent', async () => {
    await expect(probe('/delayed-body')).resolves.toMatchObject({ outcome: 'HEALTHY', httpStatus: 200, errorKind: null });
    await vi.waitFor(() => expect(timers.size).toBe(0));
    expect(bodySent).toBe(false);
  });

  it('times out when final headers are held past the deadline', async () => {
    await expect(probe('/timeout')).resolves.toMatchObject({ outcome: 'FAILED', errorKind: 'TIMEOUT', httpStatus: null });
    expect(hits.get('/timeout')).toBe(1);
    await vi.waitFor(() => expect(timers.size).toBe(0));
  });

  it('rejects caller cancellation without classifying an endpoint failure', async () => {
    const controller = new AbortController();
    const result = probe('/cancel', controller.signal);
    const cancelled = expect(result).rejects.toMatchObject({ code: 'CANCELLED' } satisfies Partial<ProbeError>);
    try {
      await vi.waitFor(() => expect(hits.get('/cancel')).toBe(1));
    } finally {
      controller.abort();
      await cancelled;
    }
    await vi.waitFor(() => expect(timers.size).toBe(0));
  });

  it('runs a small concurrent batch with a test-owned limit of three', async () => {
    const paths = Array.from({ length: 5 }, (_, index) => `/batch?item=${index}`);
    const limit = 3;
    for (let index = 0; index < paths.length; index += limit) {
      const results = await Promise.all(paths.slice(index, index + limit).map((path) => probe(path)));
      expect(results.every((result) => result.outcome === 'HEALTHY')).toBe(true);
    }
    expect(hits.get('/batch')).toBe(5);
    expect(peakBatch).toBe(3);
  });
});
