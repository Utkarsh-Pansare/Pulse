import { useEffect, useRef, useState } from 'react';
import { CheckHistory } from '../components/CheckHistory';
import { LatencyChart } from '../components/LatencyChart';
import { MetricHelp, MetricHelpProvider } from '../components/MetricHelp';
import { MonitorForm, normalSeconds, schedulingLabels } from '../components/MonitorForm';
import { CheckTime, MonitorHealth, priorities, ReadError, statusLabels } from '../components/MonitorTable';
import { ApiError, monitorError, send, usePulseRead } from '../services/api';
import { ranges } from '../services/types';
import type { Data, MonitorAnalytics, MonitorDetail, MonitorStatus, Range } from '../services/types';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function MonitorDetailsPage({ id, refresh, onExpired }: { id: string; refresh: number; onExpired: () => void }) {
  const path = uuid.test(id) ? `/monitors/${id}` : null;
  const detail = usePulseRead<Data<MonitorDetail>>(path, refresh, onExpired, id);
  const [editing, setEditing] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [range, setRange] = useState<Range>('24h');
  const [historyPage, setHistoryPage] = useState(1);
  const mutation = useRef<AbortController | null>(null);
  useEffect(() => () => mutation.current?.abort(), []);

  const unavailable = !path || detail.state.status === 'error' && detail.state.statusCode === 404;
  const monitor = unavailable ? undefined : detail.latest?.data;
  const editable = monitor?.status === 'ACTIVE' || monitor?.status === 'PAUSED';
  const available = editable && detail.state.status === 'ready' && !pending;
  const window = ranges[range];
  const analytics = usePulseRead<Data<MonitorAnalytics>>(monitor ? `${path}/analytics?range=${range}` : null, refresh, onExpired, id);

  async function changeStatus(status: MonitorStatus) {
    if (!path || !available || mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setPending(true);
    setMessage('');
    try {
      const { body } = await send<Data<MonitorDetail>>(`${path}/status`, 'PATCH', controller.signal, { status });
      if (controller.signal.aborted) return;
      detail.replace(body);
      setConfirmArchive(false);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setMessage(monitorError(error));
      if (error instanceof ApiError && (error.status === 409 || error.status === 404)) detail.retry();
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return <MetricHelpProvider><main className="dashboard management-page">
    <a className="back-link" data-pulse-link href="/monitors">← Monitors</a>
    {unavailable ? <section className="panel monitor-panel"><h1>Monitor unavailable</h1>
      <p className="panel-message">This monitor could not be opened.</p></section> :
      <>
        {detail.state.status === 'error' && <ReadError message={detail.state.message} retry={detail.retry} />}
        {!monitor && detail.state.status === 'loading' && <p className="panel-message" role="status">Loading monitor…</p>}
        {path && monitor && <>
          <div className="overview-heading management-heading">
            <div className="monitor-identity"><h1>{monitor.name}</h1><p className="subtitle endpoint">{monitor.url}</p></div>
            {editable && !editing && <div className="action-row">
              <button className="control compact" type="button" disabled={!available || confirmArchive}
                onClick={() => { setMessage(''); setEditing(true); }}>Edit settings</button>
              <button className="control compact" type="button" disabled={!available || confirmArchive}
                onClick={() => void changeStatus(monitor.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE')}>
                {monitor.status === 'ACTIVE' ? 'Pause' : 'Resume'}
              </button>
              <button className="control compact danger-control" type="button" disabled={!available || confirmArchive}
                onClick={() => { setMessage(''); setConfirmArchive(true); }}>Archive</button>
            </div>}
          </div>
          <a className="back-link" data-pulse-link href={`/incidents?monitorId=${id}`}>View monitor incidents</a>
          {confirmArchive && editable && <section className="panel monitor-panel archive-confirm" aria-labelledby="archive-title">
            <h2 id="archive-title">Archive {monitor.name}?</h2>
            <p>Archiving permanently stops checks for this monitor. Its history remains available.</p>
            <div className="action-row">
              <button className="control compact" type="button" disabled={pending} onClick={() => {
                setConfirmArchive(false);
                setMessage('');
              }}>Cancel</button>
              <button className="control compact danger-control" type="button" disabled={!available}
                onClick={() => void changeStatus('ARCHIVED')}>Confirm archive</button>
            </div>
          </section>}
          {pending && <p role="status" className="panel-message">Updating monitor…</p>}
          {message && <p className="inline-error" role="alert">{message}</p>}
          {editing && editable ? <MonitorForm monitor={monitor} onExpired={onExpired}
            onCancel={() => setEditing(false)} onConflict={detail.retry} onSave={async (fields, signal) => {
              const { body } = await send<Data<MonitorDetail>>(path, 'PATCH', signal, fields);
              if (signal.aborted) return;
              detail.replace(body);
              setEditing(false);
            }} /> :
            <section className="panel monitor-panel" aria-labelledby="settings-title">
              <h2 id="settings-title">Monitor settings</h2>
              <dl className="settings-grid">
                <div><dt><MetricHelp text="Active monitors are scheduled. Paused monitors retain history. Archived monitors are read-only.">Lifecycle</MetricHelp></dt>
                  <dd>{statusLabels[monitor.status]}</dd></div>
                <div><dt><MetricHelp text="The last known condition from scheduled observations. Stale means an observation is overdue or missing. A manual check does not change this value.">Health</MetricHelp></dt>
                  <dd><MonitorHealth monitor={monitor} showLifecycle /></dd></div>
                <div><dt><MetricHelp text="Higher priority can take precedence when checks are due together. The displayed interval is the normal schedule before adaptive timing or outage confirmation.">Priority</MetricHelp></dt>
                  <dd>{priorities[monitor.priority]} · {normalSeconds[monitor.priority]} s base interval</dd></div>
                <div><dt><MetricHelp text="Adaptive mode can lengthen the interval after a healthy streak. Priority mode gives higher-priority due checks precedence. Fixed mode uses the normal interval.">Schedule</MetricHelp></dt>
                  <dd>{schedulingLabels[monitor.schedulingMode]}</dd></div>
                <div><dt><MetricHelp text="Successful responses slower than this threshold count as degraded.">Latency threshold</MetricHelp></dt>
                  <dd>{monitor.latencyThresholdMs} ms</dd></div>
                <div><dt>Incident notifications</dt><dd>{monitor.notificationsEnabled ? 'On' : 'Off'}</dd></div>
                <div><dt><MetricHelp text="When the last completed scheduled check actually finished. A dash means Pulse has not recorded one yet.">Last check</MetricHelp></dt>
                  <dd><CheckTime value={monitor.lastCheckAt} /></dd></div>
                <div><dt><MetricHelp text="When Pulse plans to start the next scheduled observation. Inactive monitors have no planned next check.">Next check</MetricHelp></dt>
                  <dd><CheckTime value={monitor.nextCheckAt} /></dd></div>
              </dl>
            </section>}
          <div className="filter-row detail-window">
            <label>Time window<select className="range-select" value={range} onChange={(event) => {
              setRange(event.target.value as Range);
              setHistoryPage(1);
            }}>
              {Object.entries(ranges).map(([key, { label }]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
            <span className="subtitle">Applies to response times and check history.</span>
          </div>
          {analytics.state.status === 'error' && analytics.latest && <ReadError message={analytics.state.message} retry={analytics.retry} />}
          <LatencyChart monitor={monitor} options={[]} windowLabel={window.label} bucketMinutes={window.bucketMinutes}
            history={analytics.latest?.data}
            fallback={analytics.state.status === 'error' && !analytics.latest ? <ReadError message={analytics.state.message} retry={analytics.retry} />
              : analytics.state.status === 'loading' ? <p className="panel-message" role="status">Loading response times…</p> : undefined} />
          <CheckHistory id={id} active={monitor.status === 'ACTIVE'} range={range} page={historyPage}
            refresh={refresh} onPage={setHistoryPage} onExpired={onExpired} />
        </>}
      </>}
  </main></MetricHelpProvider>;
}
