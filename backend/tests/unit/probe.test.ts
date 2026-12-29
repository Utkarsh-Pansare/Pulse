import type { LookupAddress } from 'node:dns';
import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProbeError, probeOnce } from '../../src/modules/checks/probe.js';
import { parseTargetPolicy } from '../../src/modules/monitors/target.js';

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), http: vi.fn(), https: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: mocks.lookup }));
vi.mock('node:http', () => ({ request: mocks.http }));
vi.mock('node:https', () => ({ request: mocks.https }));

const target = 'https://service.example.test:8443/check';
const policy = parseTargetPolicy('https://service.example.test:8443', 'http://localhost:4000', false);
const publicAddress: LookupAddress = { address: '8.8.8.8', family: 4 };
const startedAt = '2026-01-01T00:00:00.000Z';

function fakeRequest(url: URL, options: RequestOptions, receive: (response: { statusCode: number; destroy: () => void }) => void) {
  const client = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  const destroyBody = vi.fn();
  exchanges.push({ url, options, client, destroyBody, headers: (statusCode: number) => receive({ statusCode, destroy: destroyBody }) });
  return client;
}

const exchanges: {
  url: URL; options: RequestOptions; client: ReturnType<typeof fakeRequest>; destroyBody: ReturnType<typeof vi.fn>;
  headers: (statusCode: number) => void;
}[] = [];

function holdDns() {
  let resolve!: (addresses: LookupAddress[]) => void;
  mocks.lookup.mockReturnValueOnce(new Promise<LookupAddress[]>((done) => { resolve = done; }));
  return resolve;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date(startedAt));
  mocks.lookup.mockReset().mockResolvedValue([publicAddress]);
  mocks.http.mockReset().mockImplementation(fakeRequest);
  mocks.https.mockReset().mockImplementation(fakeRequest);
  exchanges.length = 0;
});

afterEach(() => {
  const remaining = vi.getTimerCount();
  vi.useRealTimers();
  expect(remaining).toBe(0);
});

describe('one HTTP observation', () => {
  it.each([
    [200, 150, 'HEALTHY', null], [204, 500, 'HEALTHY', null], [200, 501, 'DEGRADED', null],
    [200, 900, 'DEGRADED', null], [302, 10, 'FAILED', 'HTTP_STATUS'],
    [500, 10, 'FAILED', 'HTTP_STATUS'], [503, 10, 'FAILED', 'HTTP_STATUS'],
  ])('classifies HTTP %i at %i ms', async (status, milliseconds, outcome, errorKind) => {
    const pending = probeOnce(target, 500, policy);
    await vi.advanceTimersByTimeAsync(milliseconds);
    exchanges[0].headers(status);
    expect(await pending).toEqual({
      startedAt,
      finishedAt: new Date(Date.parse(startedAt) + milliseconds).toISOString(),
      durationMs: milliseconds, httpStatus: status, outcome, errorKind,
    });
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0].client.end).toHaveBeenCalledOnce();
    expect(exchanges[0].destroyBody).toHaveBeenCalledOnce();
  });

  it('uses a single deadline covering DNS and headers and discards late responses', async () => {
    const resolveDns = holdDns();
    const pending = probeOnce(target, 500, policy);
    await vi.advanceTimersByTimeAsync(1500);
    resolveDns([publicAddress]);
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toMatchObject({ durationMs: 2000, outcome: 'FAILED', errorKind: 'TIMEOUT', httpStatus: null });
    expect(exchanges[0].client.destroy).toHaveBeenCalledOnce();
    exchanges[0].headers(200);
    expect(exchanges[0].destroyBody).toHaveBeenCalledOnce();
  });

  it('times out during DNS and never connects on a late resolution', async () => {
    const resolveDns = holdDns();
    const pending = probeOnce(target, 500, policy);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toMatchObject({ outcome: 'FAILED', errorKind: 'TIMEOUT', httpStatus: null });
    resolveDns([publicAddress]);
    await Promise.resolve();
    expect(exchanges).toHaveLength(0);
  });

  it('reports DNS, empty resolution, and connection errors as separate observations', async () => {
    mocks.lookup.mockRejectedValueOnce(new Error('Lookup failed')).mockResolvedValueOnce([]);
    await expect(probeOnce(target, 500, policy)).resolves.toMatchObject({ outcome: 'FAILED', errorKind: 'DNS', httpStatus: null });
    await expect(probeOnce(target, 500, policy)).resolves.toMatchObject({ outcome: 'FAILED', errorKind: 'DNS', httpStatus: null });
    const pending = probeOnce(target, 500, policy);
    await vi.advanceTimersByTimeAsync(50);
    exchanges[0].client.emit('error', new Error('Connection failed'));
    expect(await pending).toMatchObject({ outcome: 'FAILED', errorKind: 'CONNECTION', httpStatus: null });
  });

  it('treats cancellation before and during DNS as a typed error', async () => {
    const first = new AbortController();
    first.abort();
    await expect(probeOnce(target, 500, policy, first.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(mocks.lookup).not.toHaveBeenCalled();

    const resolveDns = holdDns();
    const second = new AbortController();
    const removeListener = vi.spyOn(second.signal, 'removeEventListener');
    const pending = probeOnce(target, 500, policy, second.signal);
    const cancelled = expect(pending).rejects.toBeInstanceOf(ProbeError);
    second.abort();
    await cancelled;
    expect(removeListener).toHaveBeenCalledOnce();
    resolveDns([publicAddress]);
    await Promise.resolve();
    expect(exchanges).toHaveLength(0);
  });

  it('removes the caller abort listener after ordinary response headers', async () => {
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const pending = probeOnce(target, 500, policy, controller.signal);
    await vi.advanceTimersByTimeAsync(50);
    exchanges[0].headers(200);
    expect(await pending).toMatchObject({ outcome: 'HEALTHY' });
    controller.abort();
    expect(removeListener).toHaveBeenCalledOnce();
    expect(exchanges[0].client.destroy).not.toHaveBeenCalled();
  });
});

describe('destination enforcement', () => {
  it.each([
    'https://service.example.test/check', 'https://wrong.example.test:8443/check',
    'https://name:password@service.example.test:8443/check', 'http://localhost:4001/check', '/relative',
  ])('denies %s before DNS or transport', async (url) => {
    await expect(probeOnce(url, 500, policy)).rejects.toMatchObject({ code: 'TARGET_NOT_ALLOWED' });
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(exchanges).toHaveLength(0);
  });

  it.each([
    ['127.0.0.1', 4], ['0.0.0.0', 4], ['10.0.0.1', 4], ['100.64.0.2', 4], ['169.254.0.1', 4],
    ['192.0.2.2', 4], ['198.18.0.1', 4], ['224.0.0.1', 4], ['240.0.0.1', 4],
    ['::', 6], ['::1', 6], ['::ffff:8.8.8.8', 6], ['fc00::1', 6], ['fe80::1%iface', 6],
    ['ff02::1', 6], ['2001:db8::1', 6], ['2002:0808:0808::1', 6], ['3fff::1', 6],
    ['4000::1', 6], ['8.8.8.8', 6],
  ])('rejects the full answer set containing disallowed address %s', async (address, family) => {
    mocks.lookup.mockResolvedValueOnce([publicAddress, { address, family }]);
    await expect(probeOnce(target, 500, policy)).rejects.toMatchObject({ code: 'TARGET_NOT_ALLOWED' });
    expect(exchanges).toHaveLength(0);
  });

  it('pins a validated address while preserving the original host and TLS verification', async () => {
    const ipv6 = { address: '2606:4700:4700::1111', family: 6 };
    mocks.lookup.mockResolvedValueOnce([ipv6, publicAddress]);
    const pending = probeOnce(target, 500, policy);
    await vi.advanceTimersByTimeAsync(20);
    const exchange = exchanges[0];
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith('service.example.test', { all: true, verbatim: true });
    expect(mocks.https).toHaveBeenCalledOnce();
    expect(exchange.url.host).toBe('service.example.test:8443');
    expect(exchange.options).toMatchObject({ method: 'GET', agent: false, rejectUnauthorized: true });
    const pinned = vi.fn();
    exchange.options.lookup?.(exchange.url.hostname, { all: true }, pinned);
    expect(pinned).toHaveBeenCalledExactlyOnceWith(null, [ipv6]);
    expect(mocks.lookup).toHaveBeenCalledOnce();
    exchange.headers(200);
    await expect(pending).resolves.toMatchObject({ outcome: 'HEALTHY' });
  });

  it('permits loopback resolution only for the exact simulator origin', async () => {
    const simulator = 'http://localhost:4000/healthy';
    await expect(probeOnce(simulator, 500, { ...policy, simulatorOrigin: undefined })).rejects.toMatchObject({ code: 'TARGET_NOT_ALLOWED' });
    mocks.lookup.mockResolvedValueOnce([{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]);
    const pending = probeOnce(simulator, 500, policy);
    await vi.advanceTimersByTimeAsync(20);
    expect(mocks.http).toHaveBeenCalledOnce();
    exchanges[0].headers(200);
    await expect(pending).resolves.toMatchObject({ outcome: 'HEALTHY' });
  });
});
