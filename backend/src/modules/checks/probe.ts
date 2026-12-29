import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { ApiError } from '../../middleware/error.js';
import { validateTarget, type parseTargetPolicy } from '../monitors/target.js';

const deadlineMs = 2_000;
const globalIPv6 = ipaddr.IPv6.parseCIDR('2000::/3');

type ErrorKind = 'HTTP_STATUS' | 'TIMEOUT' | 'DNS' | 'CONNECTION';

export type ProbeResult = {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  httpStatus: number | null;
  outcome: 'HEALTHY' | 'DEGRADED' | 'FAILED';
  errorKind: ErrorKind | null;
};

export class ProbeError extends Error {
  constructor(readonly code: 'CANCELLED' | 'TARGET_NOT_ALLOWED') {
    super(code === 'CANCELLED' ? 'The probe was cancelled.' : 'The probe destination is not allowed.');
  }
}

function addressAllowed(record: LookupAddress, simulator: boolean) {
  const { address, family } = record;
  if ((family !== 4 && family !== 6) || isIP(address) !== family || address.includes('%')) {
    return false;
  }
  const parsed = ipaddr.parse(address);
  if (simulator) {
    return parsed.range() === 'loopback';
  }
  return parsed.range() === 'unicast' && (!(parsed instanceof ipaddr.IPv6) || parsed.match(globalIPv6));
}

export async function probeOnce(
  url: string,
  latencyThresholdMs: number,
  policy: ReturnType<typeof parseTargetPolicy>,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  if (signal?.aborted) {
    throw new ProbeError('CANCELLED');
  }
  if (!Number.isInteger(latencyThresholdMs) || latencyThresholdMs < 1 || latencyThresholdMs >= deadlineMs) {
    throw new RangeError('Expected a latency threshold from 1 to 1999 milliseconds.');
  }

  let target: URL;
  try {
    target = new URL(validateTarget(url, policy));
  } catch (error) {
    if (error instanceof ApiError) {
      throw new ProbeError('TARGET_NOT_ALLOWED');
    }
    throw error;
  }

  const simulator = target.origin === policy.simulatorOrigin;
  const hostname = target.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  const startedAt = Date.now();
  const start = performance.now();
  const elapsed = () => performance.now() - start;

  return new Promise((resolve, reject) => {
    let pending: ClientRequest | undefined;
    let settled = false;
    const deadline = setTimeout(() => fail('TIMEOUT'), deadlineMs);
    signal?.addEventListener('abort', cancel, { once: true });

    function settle() {
      if (settled) return false;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      return true;
    }

    function complete(httpStatus: number | null, errorKind: ErrorKind | null, durationMs: number) {
      if (!settle()) return;
      resolve({
        startedAt: new Date(startedAt).toISOString(),
        finishedAt: new Date(startedAt + durationMs).toISOString(),
        durationMs,
        httpStatus,
        outcome: errorKind ? 'FAILED' : durationMs <= latencyThresholdMs ? 'HEALTHY' : 'DEGRADED',
        errorKind,
      });
    }

    function fail(kind: 'TIMEOUT' | 'DNS' | 'CONNECTION') {
      if (settled) return;
      const duration = elapsed();
      complete(null, duration >= deadlineMs ? 'TIMEOUT' : kind, Math.ceil(duration));
      pending?.destroy();
    }

    function stop(code: ProbeError['code']) {
      if (!settle()) return;
      reject(new ProbeError(code));
      pending?.destroy();
    }

    function cancel() {
      stop('CANCELLED');
    }

    function receiveHeaders(status: number | undefined) {
      const duration = elapsed();
      if (duration >= deadlineMs) {
        fail('TIMEOUT');
      } else if (status === undefined || status < 100 || status > 599) {
        fail('CONNECTION');
      } else {
        complete(status, status >= 200 && status < 300 ? null : 'HTTP_STATUS', Math.ceil(duration));
      }
    }

    function connect(records: LookupAddress[]) {
      if (settled) return;
      if (elapsed() >= deadlineMs) {
        fail('TIMEOUT');
        return;
      }
      if (!records.length) {
        fail('DNS');
        return;
      }
      if (!records.every((record) => addressAllowed(record, simulator))) {
        stop('TARGET_NOT_ALLOWED');
        return;
      }

      const address = records[0];
      const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
      try {
        pending = request(target, {
          method: 'GET', agent: false, rejectUnauthorized: true,
          // Keep the URL hostname for Host and TLS while pinning the socket address.
          lookup: (_hostname, options, callback) => {
            if (options.all) callback(null, [address]);
            else callback(null, address.address, address.family);
          },
        }, (response) => {
          receiveHeaders(response.statusCode);
          response.destroy();
        });
        pending.once('upgrade', (response, socket) => {
          receiveHeaders(response.statusCode);
          socket.destroy();
        });
        pending.once('error', () => fail('CONNECTION'));
        pending.end();
      } catch {
        fail('CONNECTION');
      }
    }

    if (family) {
      connect([{ address: hostname, family }]);
    } else {
      void lookup(hostname, { all: true, verbatim: true }).then(connect, () => fail('DNS'));
    }
  });
}
