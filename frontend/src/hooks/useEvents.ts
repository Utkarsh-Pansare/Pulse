import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, read } from '../services/api';
import { demoStore } from '../demo/store';
import { isUuid } from '../services/types';
import type { Data, User } from '../services/types';

const burstMs = 300;
const reconcileMs = 60_000;
const probeMs = 10_000;

export type RefreshBatch = { monitors: ReadonlySet<string> | null; snapshotSince?: number };
type Listener = (batch: RefreshBatch) => void;
export type SubscribeRefresh = (listener: Listener) => () => void;
type Status = 'connecting' | 'live' | 'reconnecting' | 'closed';

export const useEvents = import.meta.env.MODE === 'demo'
  ? () => ({ status: 'connecting' as Status, subscribe: demoStore().subscribeRefresh, reconnect: () => {} })
  : useNetworkEvents;

function useNetworkEvents(accountId: string | undefined, onExpired: () => void) {
  const listeners = useRef(new Set<Listener>());
  const reconnect = useRef<(() => void) | undefined>(undefined);
  const [status, setStatus] = useState<Status>('connecting');
  const subscribe = useCallback<SubscribeRefresh>((listener) => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);

  useEffect(() => {
    if (!accountId || typeof EventSource === 'undefined') return;
    let disposed = false;
    let source: EventSource | undefined;
    let burst: number | undefined;
    let reconciliation: number | undefined;
    let probeTimer: number | undefined;
    let probeDeadline: number | undefined;
    let probe: AbortController | undefined;
    let nextProbe = 0;
    let lastSnapshot = Date.now();
    let openedAt = 0;
    let greeting = false;
    let missed = false;
    let all = false;
    let monitors = new Set<string>();
    let snapshotSince: number | undefined;
    let hasChange = false;

    function scheduleReconciliation() {
      window.clearTimeout(reconciliation);
      if (document.visibilityState !== 'visible') return;
      reconciliation = window.setTimeout(() => enqueue(null), Math.max(0, lastSnapshot + reconcileMs - Date.now()));
    }

    function enqueue(id: string | null, since?: number) {
      if (disposed) return;
      if (document.visibilityState !== 'visible') { missed = true; return; }
      if (id === null) all = true;
      else monitors.add(id.toLowerCase());
      if (since === undefined) hasChange = true;
      else snapshotSince = since;
      if (burst !== undefined) return;
      burst = window.setTimeout(() => {
        burst = undefined;
        const batch: RefreshBatch = { monitors: all ? null : monitors, snapshotSince: hasChange ? undefined : snapshotSince };
        all = false;
        monitors = new Set();
        snapshotSince = undefined;
        hasChange = false;
        if (document.visibilityState !== 'visible') { missed = true; return; }
        if (batch.monitors === null) {
          lastSnapshot = Date.now();
          scheduleReconciliation();
        }
        for (const listener of listeners.current) listener(batch);
      }, burstMs);
    }

    function visibilityChanged() {
      if (document.visibilityState !== 'visible') { window.clearTimeout(reconciliation); return; }
      if (missed || Date.now() - lastSnapshot >= reconcileMs) {
        missed = false;
        enqueue(null);
      } else scheduleReconciliation();
    }

    function connected() {
      openedAt = Date.now();
      greeting = true;
      window.clearTimeout(probeTimer);
      probeTimer = undefined;
      setStatus('live');
      enqueue(null, openedAt - burstMs);
    }

    function invalidated(event: Event) {
      const value: unknown = (event as MessageEvent).data;
      if (typeof value !== 'string') return;
      let payload: { monitorId?: unknown } | null;
      try { payload = JSON.parse(value); } catch { return; }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      const id = payload.monitorId;
      if (id !== null && !isUuid(id)) return;
      // The server sends an initial null refresh immediately after opening the stream.
      const initial = greeting && id === null && Date.now() < openedAt + burstMs;
      greeting = false;
      enqueue(id, initial ? openedAt - burstMs : undefined);
    }

    function verifySession() {
      if (disposed || probe) return;
      if (Date.now() < nextProbe) {
        if (probeTimer === undefined) probeTimer = window.setTimeout(() => {
          probeTimer = undefined;
          if (source?.readyState !== EventSource.OPEN) verifySession();
        }, nextProbe - Date.now());
        return;
      }
      nextProbe = Date.now() + probeMs;
      const controller = new AbortController();
      probe = controller;
      probeDeadline = window.setTimeout(() => controller.abort(), 8_000);
      void read<Data<User>>('/auth/me', controller.signal).then(({ data }) => {
        if (!controller.signal.aborted && data.id !== accountId) onExpired();
      }).catch((error: unknown) => {
        if (!controller.signal.aborted && error instanceof ApiError && error.status === 401) onExpired();
      }).finally(() => {
        if (probe === controller) {
          window.clearTimeout(probeDeadline);
          probe = undefined;
        }
      });
    }

    function disconnected() {
      if (disposed || !source) return;
      setStatus(source.readyState === EventSource.CLOSED ? 'closed' : 'reconnecting');
      verifySession();
    }

    function detach() {
      source?.removeEventListener('open', connected);
      source?.removeEventListener('error', disconnected);
      source?.removeEventListener('refresh', invalidated);
      source?.close();
      source = undefined;
    }

    function connect() {
      if (disposed) return;
      setStatus('connecting');
      source = new EventSource('/api/v1/events');
      source.addEventListener('open', connected);
      source.addEventListener('error', disconnected);
      source.addEventListener('refresh', invalidated);
    }

    reconnect.current = () => {
      if (source?.readyState !== EventSource.CLOSED) return;
      detach();
      connect();
    };
    document.addEventListener('visibilitychange', visibilityChanged);
    scheduleReconciliation();
    // Skip the synthetic setup that StrictMode immediately disposes.
    queueMicrotask(connect);
    return () => {
      disposed = true;
      reconnect.current = undefined;
      detach();
      probe?.abort();
      window.clearTimeout(burst);
      window.clearTimeout(reconciliation);
      window.clearTimeout(probeTimer);
      window.clearTimeout(probeDeadline);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [accountId, onExpired]);

  return { status, subscribe, reconnect: () => reconnect.current?.() };
}
