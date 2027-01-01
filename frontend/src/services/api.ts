import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { SubscribeRefresh } from '../hooks/useEvents';
import { demoRequest } from '../demo/api';
import type { Data, User } from './types';

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string,
    readonly fields?: Record<string, string>, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'ApiError';
  }
}

type ErrorBody = { error?: { message?: string; code?: string; fields?: Record<string, string> } };

const request = import.meta.env.MODE === 'demo' ? demoRequest : networkRequest;

async function networkRequest<T>(path: string, options: RequestInit = {}) {
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, { ...options, credentials: 'same-origin' });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError(0, 'Could not reach Pulse. Check your connection and try again.');
  }

  const retryAfter = response.headers.get('Retry-After');
  const seconds = retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) : NaN;
  const retryAfterMs = Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : undefined;
  const meta = { status: response.status, location: response.headers.get('Location'), retryAfterMs };
  if (response.status === 204) return { ...meta, body: undefined as T };
  const body: T & ErrorBody | null = await response.json().catch(() => null);
  if (options.signal?.aborted) throw options.signal.reason;
  if (!response.ok) {
    throw new ApiError(
      response.status,
      body?.error?.message ?? 'Pulse could not complete the request. Try again.',
      body?.error?.code,
      body?.error?.fields,
      retryAfterMs,
    );
  }
  if (!body || typeof body !== 'object' || !('data' in body)) {
    throw new ApiError(response.status, 'Pulse returned an unexpected response. Try again.');
  }
  return { ...meta, body: body as T };
}

export function readResponse<T>(path: string, signal: AbortSignal) {
  return request<T>(path, { signal, redirect: 'error' });
}

export async function read<T>(path: string, signal?: AbortSignal) {
  return (await request<T>(path, { signal })).body;
}

export function send<T>(path: string, method: 'POST' | 'PATCH', signal: AbortSignal, fields?: object) {
  return request<T>(path, {
    method, signal, redirect: 'error',
    ...(fields === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
    }),
  });
}

export async function submitAuth(
  mode: 'login' | 'register',
  fields: { name?: string; email: string; password: string },
  signal: AbortSignal,
) {
  return (await request<Data<User>>(`/auth/${mode}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
    signal,
  })).body;
}

export function endSession(signal: AbortSignal) {
  return request<void>('/auth/logout', { method: 'POST', signal });
}

export function errorMessage(error: unknown) {
  return error instanceof ApiError ? error.message : 'Something went wrong. Try again.';
}

export function monitorError(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'TARGET_NOT_ALLOWED': return 'Use an endpoint approved for monitoring by this Pulse server.';
      case 'MONITOR_LIMIT': return 'This account has reached its monitor limit. Active and paused monitors count toward it.';
      case 'OPEN_INCIDENT': return 'This monitor has an open incident. Resolve it before archiving.';
      case 'INVALID_TRANSITION': return 'That action is no longer available for the current monitor status.';
    }
  }
  return errorMessage(error);
}

type ReadState<T> =
  | { status: 'idle' | 'loading' }
  | { status: 'ready'; value: T }
  | { status: 'error'; message: string; statusCode?: number };

export const LiveUpdates = createContext<SubscribeRefresh | undefined>(undefined);

export function usePulseRead<T>(path: string | null, refresh: number, onExpired: () => void,
  monitorId?: string | ((latest: T | undefined) => string | undefined)) {
  const subscribe = useContext(LiveUpdates);
  const [finished, setFinished] = useState<{ path: string; state: ReadState<T>; latest?: T }>();
  const result = finished?.path === path ? finished : undefined;
  const scope = typeof monitorId === 'function' ? monitorId(result?.latest) : monitorId;
  const lastRefresh = useRef(refresh);
  const active = useRef<{ path: string; refresh: (snapshotSince?: number) => void; replace: (value: T) => void } | null>(null);

  useEffect(() => {
    if (!path) return;
    let disposed = false;
    let pending: AbortController | undefined;
    let queued = false;
    let freshRead = -Infinity;
    const currentPath = path;

    function start(snapshotSince?: number) {
      if (disposed || (snapshotSince !== undefined && freshRead >= snapshotSince)) return;
      if (pending) { queued = true; return; }
      const controller = new AbortController();
      pending = controller;
      freshRead = Date.now();
      void read<T>(currentPath, controller.signal).then((value) => {
        if (!controller.signal.aborted) setFinished({ path: currentPath, state: { status: 'ready', value }, latest: value });
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        freshRead = -Infinity;
        const statusCode = error instanceof ApiError ? error.status : undefined;
        if (statusCode === 401) { queued = false; onExpired(); }
        else setFinished((current) => ({ path: currentPath,
          latest: statusCode !== 404 && current?.path === currentPath ? current.latest : undefined,
          state: { status: 'error', message: errorMessage(error), statusCode } }));
      }).finally(() => {
        if (pending !== controller) return;
        pending = undefined;
        if (queued) { queued = false; start(); }
      });
    }

    const resource = {
      path, refresh: start,
      replace(value: T) {
        pending?.abort();
        freshRead = Date.now();
        setFinished({ path: currentPath, state: { status: 'ready', value }, latest: value });
      },
    };
    active.current = resource;
    queueMicrotask(() => { if (!pending) start(); });
    return () => {
      disposed = true;
      queued = false;
      pending?.abort();
      if (active.current === resource) active.current = null;
    };
  }, [onExpired, path]);

  useEffect(() => {
    if (lastRefresh.current === refresh) return;
    lastRefresh.current = refresh;
    active.current?.refresh();
  }, [refresh]);

  useEffect(() => {
    if (!path) return;
    return subscribe?.((batch) => {
      if (scope && batch.monitors && !batch.monitors.has(scope.toLowerCase())) return;
      active.current?.refresh(batch.snapshotSince);
    });
  }, [path, scope, subscribe]);

  const state: ReadState<T> = !path ? { status: 'idle' } : result?.state ?? { status: 'loading' };
  return {
    state,
    latest: result?.latest,
    retry: () => active.current?.refresh(),
    replace: (value: T) => {
      if (active.current && active.current.path === path) active.current.replace(value);
    },
  };
}
