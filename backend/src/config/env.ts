import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseTargetPolicy } from '../modules/monitors/target.js';

const envPath = fileURLToPath(new URL('../../../.env', import.meta.url));

function loadRootEnvironment() {
  try {
    loadEnvFile(envPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Could not load the root .env file.');
    }
  }
}

function validateNodeEnvironment(env: NodeJS.ProcessEnv) {
  const mode = env.NODE_ENV ?? 'development';
  if (mode !== 'development' && mode !== 'test' && mode !== 'production') {
    throw new Error('NODE_ENV must be development, test, or production.');
  }
  return mode;
}

function positiveInteger(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 1) {
  const value = env[key] ?? String(fallback);
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < min || number > 2_147_483_647) {
    throw new Error(`${key} must be an integer between ${min} and 2147483647.`);
  }
  return number;
}

function parseRedisTarget(value: string | undefined, key: 'REDIS_URL' | 'TEST_REDIS_URL') {
  try {
    const url = new URL(value ?? '');
    if (!['redis:', 'rediss:'].includes(url.protocol) || !url.hostname || url.search || url.hash ||
        !/^(?:\/[0-9]+)?$/.test(url.pathname) || /[\s\\]/.test(value ?? '')) {
      throw new Error();
    }
    const db = Number(url.pathname.slice(1));
    const port = Number(url.port || 6379);
    if (!Number.isSafeInteger(db) || db > 2_147_483_647 || port < 1 || port > 65535) throw new Error();
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return {
      host: hostname === 'localhost' ? '127.0.0.1' : hostname,
      port, db,
      username: decodeURIComponent(url.username) || undefined,
      password: decodeURIComponent(url.password) || undefined,
      tls: url.protocol === 'rediss:' ? {} : undefined,
    };
  } catch {
    throw new Error(`${key} must be a Redis URL with an optional numeric database.`);
  }
}

export function validateCheckEnvironment(env: NodeJS.ProcessEnv, process: 'scheduler' | 'worker' | 'pipeline') {
  const development = parseRedisTarget(env.REDIS_URL ?? 'redis://127.0.0.1:6379/0', 'REDIS_URL');
  const redis = process === 'pipeline' ? parseRedisTarget(env.TEST_REDIS_URL, 'TEST_REDIS_URL') : development;
  if (process === 'pipeline') {
    const loopback = ['127.0.0.1', '::1'];
    if (!loopback.includes(redis.host) || redis.db !== 1 || development.db === redis.db) {
      throw new Error('TEST_REDIS_URL must use a separate loopback Redis database 1.');
    }
  }
  const config = {
    redis,
    rate: positiveInteger(env, 'CHECK_RATE_PER_SECOND', 50),
    leaseMs: positiveInteger(env, 'CHECK_LEASE_MS', 10000, 3000),
  };
  return {
    ...config,
    tickMs: process === 'worker' ? 500 : positiveInteger(env, 'SCHEDULER_TICK_MS', 500),
    priorityAgingMs: process === 'worker' ? 5000 : positiveInteger(env, 'PRIORITY_AGING_MS', 5000),
    concurrency: process === 'scheduler' ? 10 : positiveInteger(env, 'CHECK_CONCURRENCY', 10),
  };
}

export function loadCheckEnvironment(role: 'scheduler' | 'worker' | 'pipeline') {
  loadRootEnvironment();
  if (role !== 'pipeline' && validateNodeEnvironment(process.env) === 'test') {
    throw new Error('Use the isolated pipeline suite for check processes in test mode.');
  }
  return validateCheckEnvironment(process.env, role);
}

export function loadCheckWorkerEnvironment() {
  const checks = loadCheckEnvironment('worker');
  return { ...checks, monitors: validateMonitorEnvironment(process.env) };
}

export function validateMailEnvironment(env: NodeJS.ProcessEnv) {
  const host = (env.SMTP_HOST ?? '127.0.0.1').toLowerCase();
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('SMTP_HOST must be a loopback address or localhost.');
  }
  const port = positiveInteger(env, 'SMTP_PORT', 1025);
  if (port > 65535) throw new Error('SMTP_PORT must be between 1 and 65535.');
  const from = env.MAIL_FROM ?? 'pulse@example.test';
  if (!/^[\w.!#$%&'*+/=?^\x60{|}~-]+@[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(from)) {
    throw new Error('MAIL_FROM must be a plain email address.');
  }
  return { host: host === 'localhost' ? '127.0.0.1' : host, port, from };
}

export type MailConfig = ReturnType<typeof validateMailEnvironment>;

export function loadEmailWorkerEnvironment() {
  loadRootEnvironment();
  if (validateNodeEnvironment(process.env) !== 'development') {
    throw new Error('Use development mode for local email delivery or the isolated pipeline suite for tests.');
  }
  return {
    redis: parseRedisTarget(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/0', 'REDIS_URL'),
    mail: validateMailEnvironment(process.env),
  };
}

export function validateAuthEnvironment(env: NodeJS.ProcessEnv) {
  const secure = validateNodeEnvironment(env) === 'production';
  const origin = env.APP_ORIGIN ?? (secure ? '' : 'http://localhost:5173');
  let appOrigin: string;
  try {
    if (!/^https?:\/\/(?:\[[^\]]+\]|[^:/?#@\\\s]+)(?::\d+)?$/i.test(origin)) {
      throw new Error();
    }
    appOrigin = new URL(origin).origin;
  } catch {
    throw new Error('APP_ORIGIN must be an HTTP or HTTPS origin with an optional port.');
  }

  if (!env.JWT_SECRET || !/^[a-f0-9]{64}$/i.test(env.JWT_SECRET)) {
    throw new Error('JWT_SECRET must contain 32 random bytes encoded as 64 hex characters.');
  }

  const ttl = env.JWT_TTL_SECONDS ?? '86400';
  const ttlSeconds = Number(ttl);
  if (!/^\d+$/.test(ttl) || ttlSeconds < 1 || !Number.isFinite(new Date(Date.now() + ttlSeconds * 1000).getTime())) {
    throw new Error('JWT_TTL_SECONDS must be a positive integer within the supported date range.');
  }

  return { appOrigin, secret: Buffer.from(env.JWT_SECRET, 'hex'), ttlSeconds, secure };
}

export type AuthConfig = ReturnType<typeof validateAuthEnvironment>;

export function validateMonitorEnvironment(env: NodeJS.ProcessEnv) {
  const production = validateNodeEnvironment(env) === 'production';
  const value = env.MONITOR_LIMIT ?? '100';
  const limit = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('MONITOR_LIMIT must be a positive integer.');
  }
  return {
    limit,
    ...parseTargetPolicy(env.ALLOWED_MONITOR_ORIGINS ?? '', env.SIMULATOR_ORIGIN ?? '', production),
  };
}

export type MonitorConfig = ReturnType<typeof validateMonitorEnvironment>;

export function loadApiEnvironment() {
  loadRootEnvironment();

  const value = process.env.PORT ?? '3000';
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535.');
  }
  return {
    port, auth: validateAuthEnvironment(process.env), monitors: validateMonitorEnvironment(process.env),
    manualCheckLimit: positiveInteger(process.env, 'MANUAL_CHECK_LIMIT_PER_MINUTE', 10),
  };
}

function parseDatabaseTarget(
  env: NodeJS.ProcessEnv,
  variable: 'DATABASE_URL' | 'TEST_DATABASE_URL',
  database: 'pulse_dev' | 'pulse_test',
) {
  const connectionString = env[variable];
  if (!connectionString) {
    throw new Error(`${variable} is required.`);
  }

  // Require a conventional URI so pg and the guard interpret its authority identically.
  const authority = /^(?:postgresql|postgres):\/\/[^/\s?#]+@([a-z0-9.-]+)(?::5432)?\//i;
  const rawHost = authority.exec(connectionString)?.[1];
  if (!rawHost || /[\s#\\\x00-\x1f\x7f]|%(?![a-f0-9]{2})/i.test(connectionString)) {
    throw new Error(`${variable} must be a PostgreSQL URL for a direct Neon endpoint.`);
  }

  let url: URL;
  try {
    url = new URL(connectionString);
    if (!decodeURIComponent(url.username) || !decodeURIComponent(url.password)) {
      throw new Error();
    }
  } catch {
    throw new Error(`${variable} must contain valid PostgreSQL credentials.`);
  }

  const hostname = rawHost.toLowerCase();
  const endpointId = hostname.split('.')[0];
  if (
    url.hostname.toLowerCase() !== hostname ||
    !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+neon\.tech$/.test(hostname) ||
    endpointId.endsWith('-pooler')
  ) {
    throw new Error(`${variable} must use a direct Neon host ending in .neon.tech.`);
  }
  if (url.pathname !== `/${database}`) {
    throw new Error(`${variable} must use the /${database} database.`);
  }

  const keys = new Set<string>();
  for (const [key] of url.searchParams) {
    if ((key !== 'sslmode' && key !== 'channel_binding') || keys.has(key)) {
      throw new Error(`${variable} has an unsupported or duplicate query option.`);
    }
    keys.add(key);
  }
  const sslMode = url.searchParams.get('sslmode');
  if (sslMode !== 'require' && sslMode !== 'verify-ca' && sslMode !== 'verify-full') {
    throw new Error(`${variable} must use sslmode=require, verify-ca, or verify-full.`);
  }

  return { connectionString, database, endpointId };
}

export function validateDatabaseTargets(env: NodeJS.ProcessEnv) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('Neon connections require TLS certificate verification.');
  }
  if (env.PGPORT && env.PGPORT !== '5432') {
    throw new Error('PGPORT cannot override the direct Neon port.');
  }

  const development = parseDatabaseTarget(env, 'DATABASE_URL', 'pulse_dev');
  const test = parseDatabaseTarget(env, 'TEST_DATABASE_URL', 'pulse_test');
  if (development.endpointId === test.endpointId) {
    throw new Error('DATABASE_URL and TEST_DATABASE_URL must use different Neon endpoints.');
  }
  return { development, test };
}

export function loadDatabaseTargets() {
  loadRootEnvironment();
  validateNodeEnvironment(process.env);
  return validateDatabaseTargets(process.env);
}
