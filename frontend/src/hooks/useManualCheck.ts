import { useEffect, useRef, useState } from 'react';
import { ApiError, readResponse, send } from '../services/api';
import type { Check, Data, ManualReceipt } from '../services/types';

const fallbackDelay = 2_000;
const pollBudget = 30_000;
const maxTimer = 2_147_483_647;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

type Run = { path: string; receipt: ManualReceipt; nextAt: number };
type Operation = { controller: AbortController; timer?: number; deadline?: number };
type State =
  | { status: 'idle' | 'submitting' }
  | { status: 'polling'; run: Run }
  | { status: 'waiting'; run: Run; message: string }
  | { status: 'complete'; check: Check }
  | { status: 'cooldown'; until: number; message: string }
  | { status: 'error'; message: string };

function stop(operation: Operation) {
  window.clearTimeout(operation.timer);
  window.clearTimeout(operation.deadline);
  operation.controller.abort();
}

function receiptMatches(value: ManualReceipt | Check, id: string, runId: string): value is ManualReceipt {
  return value?.monitorId === id && value.runId === runId && value.kind === 'MANUAL'
    && 'state' in value && (value.state === 'PENDING' || value.state === 'RUNNING');
}

function runPath(location: string | null, id: string, receipt: ManualReceipt) {
  if (!location || !receipt?.runId || !uuid.test(receipt.runId) || !receiptMatches(receipt, id, receipt.runId)) return null;
  const path = `/monitors/${id}/checks/${receipt.runId}`;
  const url = URL.parse(location, window.location.origin);
  if (!url || url.origin !== window.location.origin || url.username || url.password
    || url.href !== `${window.location.origin}/api/v1${path}`) return null;
  return path;
}

export function useManualCheck(id: string, active: boolean, onExpired: () => void, onCompleted: () => void) {
  const [state, setState] = useState<State>({ status: 'idle' });
  const current = useRef<Operation | null>(null);
  useEffect(() => () => {
    if (current.current) stop(current.current);
    current.current = null;
  }, []);

  const cooldown = state.status === 'cooldown' ? state : undefined;
  useEffect(() => {
    if (!cooldown) return;
    let timer: number;
    function enableWhenReady() {
      if (!cooldown) return;
      const remaining = cooldown.until - Date.now();
      if (remaining <= 0) setState({ status: 'error', message: cooldown.message });
      else timer = window.setTimeout(enableWhenReady, Math.min(remaining, maxTimer));
    }
    enableWhenReady();
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  function begin() {
    const operation: Operation = { controller: new AbortController() };
    current.current = operation;
    return operation;
  }

  function finish(operation: Operation, next: State) {
    if (current.current !== operation) return;
    current.current = null;
    stop(operation);
    setState(next);
  }

  function watch(operation: Operation, firstRun: Run, automatic: boolean) {
    let run = firstRun;
    const expires = Date.now() + pollBudget;
    setState({ status: 'polling', run });
    operation.deadline = window.setTimeout(() => finish(operation, {
      status: 'waiting', run, message: 'The check is still pending. Use Check status to continue.',
    }), pollBudget);

    function schedule() {
      const remaining = run.nextAt - Date.now();
      if (run.nextAt < expires) operation.timer = window.setTimeout(() => void poll(), Math.max(0, remaining));
    }

    async function poll() {
      if (current.current !== operation) return;
      try {
        const { status, body: { data }, retryAfterMs } = await readResponse<Data<ManualReceipt | Check>>(run.path, operation.controller.signal);
        if (current.current !== operation) return;
        if (status === 202 && receiptMatches(data, id, run.receipt.runId)) {
          run = { ...run, receipt: data, nextAt: Date.now() + (retryAfterMs ?? fallbackDelay) };
          if (automatic) {
            setState({ status: 'polling', run });
            schedule();
          } else finish(operation, { status: 'waiting', run, message: 'The check has not finished yet.' });
          return;
        }
        if (status === 200 && data?.monitorId === id && data.runId === run.receipt.runId
          && data.kind === 'MANUAL' && 'outcome' in data) {
          finish(operation, { status: 'complete', check: data });
          onCompleted();
          return;
        }
        finish(operation, { status: 'waiting', run, message: 'Pulse returned an unexpected check status. Use Check status to try again.' });
      } catch (error) {
        if (current.current !== operation) return;
        if (error instanceof ApiError && error.status === 401) {
          finish(operation, { status: 'idle' });
          onExpired();
          return;
        }
        if (error instanceof ApiError && error.retryAfterMs !== undefined) run = { ...run, nextAt: Date.now() + error.retryAfterMs };
        finish(operation, { status: 'waiting', run, message: 'Pulse could not read the check status. Use Check status to try again.' });
      }
    }

    schedule();
  }

  async function runCheck() {
    if (!active || current.current || state.status === 'waiting' || state.status === 'cooldown') return;
    const operation = begin();
    const uncertain = 'Pulse could not confirm that the check was accepted. Look in check history before trying again.';
    setState({ status: 'submitting' });
    try {
      const response = await send<Data<ManualReceipt>>(`/monitors/${id}/checks`, 'POST', operation.controller.signal);
      if (current.current !== operation) return;
      const receipt = response.body.data;
      const path = response.status === 202 && runPath(response.location, id, receipt);
      if (!path) { finish(operation, { status: 'error', message: uncertain }); return; }
      watch(operation, { path, receipt, nextAt: Date.now() + (response.retryAfterMs ?? fallbackDelay) }, true);
    } catch (error) {
      if (current.current !== operation) return;
      if (error instanceof ApiError) {
        if (error.status === 401) {
          finish(operation, { status: 'idle' });
          onExpired();
          return;
        }
        if (error.status === 429 || error.code === 'MONITOR_BUSY') {
          const delay = error.retryAfterMs ?? fallbackDelay;
          const reason = error.status === 429 ? 'The manual check limit was reached.' : 'A check is already in progress for this monitor.';
          finish(operation, { status: 'cooldown', until: Date.now() + delay,
            message: `${reason} Wait ${Math.ceil(delay / 1000)} seconds before requesting another.` });
          return;
        }
        if (error.status >= 400 && error.status < 500) {
          finish(operation, { status: 'error', message: error.message });
          return;
        }
      }
      finish(operation, { status: 'error', message: uncertain });
    }
  }

  function checkStatus() {
    if (state.status !== 'waiting' || current.current) return;
    watch(begin(), state.run, false);
  }

  return { state, runCheck, checkStatus };
}
