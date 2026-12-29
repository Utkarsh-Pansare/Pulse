import { Router, type Request } from 'express';
import type { Pool } from 'pg';
import type { AuthConfig, MonitorConfig } from '../../config/env.js';
import { requireSession, type AuthenticatedResponse } from '../../middleware/auth.js';
import { validationError } from '../../middleware/error.js';
import { normalIntervalMs, type Priority } from '../../scheduling/policy.js';
import {
  createMonitor, findMonitor, healthStates, listMonitors, schedulingModes, setMonitorStatus, statuses, updateMonitor,
  type MonitorRow, type MonitorSettings,
} from './queries.js';
import { validateTarget } from './target.js';

const priorities = Object.keys(normalIntervalMs) as Priority[];
const editable = ['name', 'priority', 'schedulingMode', 'latencyThresholdMs', 'notificationsEnabled'];
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function bodyFields(request: Request, allowed: string[]) {
  const body: unknown = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw validationError({ body: 'Expected a JSON object.' });
  }
  if (Object.keys(body).some((key) => !allowed.includes(key))) {
    throw validationError({ body: 'Contains unsupported fields.' });
  }
  return body as Record<string, unknown>;
}

export function checkQuery(request: Request, allowed: string[] = []) {
  if (Object.keys(request.query).some((key) => !allowed.includes(key))) {
    throw validationError({ query: 'Contains unsupported query parameters.' });
  }
}

export function readId(request: Request, field = 'id') {
  return readUuid(request.params[field], field);
}

export function readUuid(value: unknown, field: string) {
  if (typeof value !== 'string' || !uuid.test(value)) {
    throw validationError({ [field]: 'Expected a UUID.' });
  }
  return value;
}

function readName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 100 || name.includes('\0')) {
    throw validationError({ name: 'Expected a name from 1 to 100 characters.' });
  }
  return name;
}

function readThreshold(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1999) {
    throw validationError({ latencyThresholdMs: 'Expected an integer from 1 to 1999.' });
  }
  return value;
}

function readNotifications(value: unknown) {
  if (typeof value !== 'boolean') {
    throw validationError({ notificationsEnabled: 'Expected a boolean.' });
  }
  return value;
}

export function readEnum<T extends string>(value: unknown, choices: readonly T[], field: string) {
  const match = choices.find((choice) => choice === value);
  if (!match) {
    throw validationError({ [field]: `Expected one of ${choices.join(', ')}.` });
  }
  return match;
}

export function readPage(value: unknown, field: 'page' | 'limit', fallback: number, max: number) {
  if (value === undefined) {
    return fallback;
  }
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < 1 || number > max) {
    throw validationError({ [field]: `Expected an integer from 1 to ${max}.` });
  }
  return number;
}

function readPatch(fields: Record<string, unknown>) {
  if (!Object.keys(fields).length) {
    throw validationError({ body: 'Provide at least one editable field.' });
  }
  const patch: Partial<MonitorSettings> = {};
  if (fields.name !== undefined) patch.name = readName(fields.name);
  if (fields.priority !== undefined) patch.priority = readEnum(fields.priority, priorities, 'priority');
  if (fields.schedulingMode !== undefined) patch.schedulingMode = readEnum(fields.schedulingMode, schedulingModes, 'schedulingMode');
  if (fields.latencyThresholdMs !== undefined) patch.latencyThresholdMs = readThreshold(fields.latencyThresholdMs);
  if (fields.notificationsEnabled !== undefined) patch.notificationsEnabled = readNotifications(fields.notificationsEnabled);
  return patch;
}

function publicMonitor(row: MonitorRow, now = Date.now()) {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    priority: row.priority,
    schedulingMode: row.scheduling_mode,
    latencyThresholdMs: row.latency_threshold_ms,
    notificationsEnabled: row.notifications_enabled,
    status: row.status,
    health: row.health,
    isStale: row.status === 'ACTIVE' &&
      (row.has_coverage_gap || (row.next_check_at !== null && now >= row.next_check_at.getTime() + 2000)),
    lastCheckAt: row.last_check_at,
    nextCheckAt: row.next_check_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function rejectReadBody(request: Request) {
  if (request.body !== undefined) {
    throw validationError({ body: 'This route does not accept a request body.' });
  }
}

export function createMonitorRouter(getPool: () => Promise<Pool>, auth: AuthConfig, config: MonitorConfig) {
  const router = Router();
  router.use(requireSession(getPool, auth));

  router.post('/', async (request, response: AuthenticatedResponse) => {
    checkQuery(request);
    const fields = bodyFields(request, [...editable, 'url']);
    const name = readName(fields.name);
    const priority = readEnum(fields.priority, priorities, 'priority');
    const latencyThresholdMs = readThreshold(fields.latencyThresholdMs);
    const schedulingMode = fields.schedulingMode === undefined ? 'ADAPTIVE' : readEnum(fields.schedulingMode, schedulingModes, 'schedulingMode');
    const notificationsEnabled = fields.notificationsEnabled === undefined ? true : readNotifications(fields.notificationsEnabled);
    const url = validateTarget(fields.url, config);
    const monitor = await createMonitor(await getPool(), response.locals.user.id, config.limit, {
      name, url, priority, schedulingMode, latencyThresholdMs, notificationsEnabled,
    });
    response.status(201).json({ data: publicMonitor(monitor) });
  });

  router.get('/', async (request, response: AuthenticatedResponse) => {
    rejectReadBody(request);
    checkQuery(request, ['page', 'limit', 'status', 'health', 'priority']);
    const { status, health, priority } = request.query;
    const page = readPage(request.query.page, 'page', 1, Number.MAX_SAFE_INTEGER);
    const limit = readPage(request.query.limit, 'limit', 20, 100);
    const rows = await listMonitors(await getPool(), response.locals.user.id, {
      page, limit,
      status: status === undefined ? undefined : readEnum(status, statuses, 'status'),
      health: health === undefined ? undefined : readEnum(health, healthStates, 'health'),
      priority: priority === undefined ? undefined : readEnum(priority, priorities, 'priority'),
    });
    const now = Date.now();
    response.json({ data: rows.slice(0, limit).map((row) => publicMonitor(row, now)), meta: { page, limit, hasNext: rows.length > limit } });
  });

  router.get('/:id', async (request, response: AuthenticatedResponse) => {
    rejectReadBody(request);
    checkQuery(request);
    const id = readId(request);
    const monitor = await findMonitor(await getPool(), response.locals.user.id, id);
    response.json({ data: publicMonitor(monitor) });
  });

  router.patch('/:id', async (request, response: AuthenticatedResponse) => {
    checkQuery(request);
    const id = readId(request);
    const patch = readPatch(bodyFields(request, editable));
    const monitor = await updateMonitor(await getPool(), response.locals.user.id, id, patch);
    response.json({ data: publicMonitor(monitor) });
  });

  router.patch('/:id/status', async (request, response: AuthenticatedResponse) => {
    checkQuery(request);
    const id = readId(request);
    const status = readEnum(bodyFields(request, ['status']).status, statuses, 'status');
    const monitor = await setMonitorStatus(await getPool(), response.locals.user.id, id, status);
    response.json({ data: publicMonitor(monitor) });
  });

  return router;
}
