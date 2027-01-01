import { useState } from 'react';
import { MetricHelpProvider } from '../components/MetricHelp';
import { MonitorForm } from '../components/MonitorForm';
import { healthLabels, MonitorTable, priorities, ReadError, statusLabels } from '../components/MonitorTable';
import { ApiError, send, usePulseRead } from '../services/api';
import { demoStore } from '../demo/store';
import type { Data, List, Monitor, MonitorDetail } from '../services/types';

const filters = { status: statusLabels, priority: priorities, health: healthLabels } as const;

export function MonitorsPage({ refresh, onExpired, onCreated }: {
  refresh: number; onExpired: () => void; onCreated: (id: string) => void;
}) {
  const [page, setPage] = useState(1);
  const [selection, setSelection] = useState({ status: '', priority: '', health: '' });
  const [creating, setCreating] = useState(false);
  const query = new URLSearchParams({ page: String(page), limit: '20' });
  for (const [key, value] of Object.entries(selection)) if (value) query.set(key, value);
  const list = usePulseRead<List<Monitor>>(`/monitors?${query}`, refresh, onExpired);
  const filtered = Object.values(selection).some(Boolean);

  return <MetricHelpProvider><main className="dashboard management-page">
    <div className="overview-heading management-heading">
      <div><h1>Monitors</h1><p className="subtitle">Manage endpoints and open their check history.</p></div>
      {!creating && <button className="control primary" type="button" onClick={() => setCreating(true)}>New monitor</button>}
    </div>
    {creating && <MonitorForm onCancel={() => setCreating(false)} onExpired={onExpired} onConflict={list.retry}
      onSave={async (fields, signal) => {
        const response = await send<Data<MonitorDetail>>('/monitors', 'POST', signal, fields);
        if (response.status !== 201) throw new ApiError(response.status, 'Pulse could not confirm creation. Refresh the monitor list before trying again.');
        if (!signal.aborted) onCreated(response.body.data.id);
      }} />}
    <div className="filter-row" aria-label="Monitor filters" role="group">
      {Object.entries(filters).map(([key, options]) => {
        const field = key as keyof typeof selection;
        const label = { status: 'Status', priority: 'Priority', health: 'Health' }[field];
        return <label key={field}>{label}
          <select className="range-select" value={selection[field]} onChange={(event) => {
            setSelection({ ...selection, [field]: event.target.value });
            setPage(1);
          }}>
            <option value="">{field === 'status' ? 'Active and paused' : 'Any'}</option>
            {Object.entries(options).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select>
        </label>;
      })}
    </div>
    {list.latest && list.state.status === 'error' && <ReadError message={list.state.message} retry={list.retry} />}
    {list.latest ? <MonitorTable monitors={list.latest} now={import.meta.env.MODE === 'demo' ? demoStore().snapshot().clock : Date.now()} onPage={setPage}
      emptyMessage={filtered ? 'No monitors match these filters.' : page === 1 ? 'No monitors yet. Create your first monitor to get started.' : 'No monitors on this page.'} /> :
      <section className="panel monitor-panel">
        {list.state.status === 'error' ? <ReadError message={list.state.message} retry={list.retry} />
          : <p className="panel-message" role="status">Loading monitors…</p>}
        {page > 1 && <button type="button" className="control compact" onClick={() => setPage(page - 1)}>Previous</button>}
      </section>}
  </main></MetricHelpProvider>;
}
