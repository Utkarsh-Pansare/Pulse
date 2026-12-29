import { isIP } from 'node:net';
import { ApiError, validationError } from '../../middleware/error.js';

function parseAbsoluteUrl(value: string) {
  if (/[\s\x00-\x1f\x7f\\]|%(?![\da-f]{2})/i.test(value)) {
    return null;
  }
  return URL.parse(value);
}

function isPublicDnsName(hostname: string) {
  const name = hostname.replace(/\.$/, '');
  const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const localSuffix = /(?:^|\.)(?:localhost|local|internal|localdomain|lan|home\.arpa)$/;
  return name.length <= 253 && isIP(name) === 0 && dnsName.test(name) && !localSuffix.test(name);
}

function isLoopback(hostname: string) {
  return hostname === 'localhost' || hostname === '[::1]' || (isIP(hostname) === 4 && hostname.startsWith('127.'));
}

function parseConfiguredOrigin(value: string) {
  if (!/^https?:\/\/(?:\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?\/?$/i.test(value)) {
    return null;
  }
  return parseAbsoluteUrl(value);
}

export function parseTargetPolicy(allowed: string, simulator: string, production: boolean) {
  const allowedOrigins = new Set<string>();
  for (const entry of allowed.trim() ? allowed.split(',') : []) {
    const url = parseConfiguredOrigin(entry.trim());
    if (!url || !isPublicDnsName(url.hostname)) {
      throw new Error('ALLOWED_MONITOR_ORIGINS must contain HTTP(S) origins with public DNS names.');
    }
    allowedOrigins.add(url.origin);
  }

  let simulatorOrigin: string | undefined;
  if (simulator.trim()) {
    if (production) {
      throw new Error('SIMULATOR_ORIGIN is only allowed outside production.');
    }
    const url = parseConfiguredOrigin(simulator.trim());
    if (!url || !isLoopback(url.hostname)) {
      throw new Error('SIMULATOR_ORIGIN must be a local loopback HTTP(S) origin.');
    }
    simulatorOrigin = url.origin;
  }
  return { allowedOrigins, simulatorOrigin };
}

export function validateTarget(value: unknown, policy: ReturnType<typeof parseTargetPolicy>) {
  const url = typeof value === 'string' ? parseAbsoluteUrl(value) : null;
  if (!url || typeof value !== 'string') {
    throw validationError({ url: 'Expected an absolute HTTP(S) URL.' });
  }
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority && (url.protocol === 'http:' || url.protocol === 'https:')) {
    throw validationError({ url: 'Expected an absolute HTTP(S) URL.' });
  }
  if (
    !authority || authority.includes('@') || value.includes('#') ||
    (url.origin !== policy.simulatorOrigin && (!isPublicDnsName(url.hostname) || !policy.allowedOrigins.has(url.origin)))
  ) {
    throw new ApiError(403, 'TARGET_NOT_ALLOWED', 'The monitor URL is not an approved target.');
  }
  return url.href;
}
