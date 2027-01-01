import type { List, Monitor } from '../services/types';
import { MetricHelp } from './MetricHelp';

export const healthLabels = {
  UNKNOWN: 'Unknown', HEALTHY: 'Healthy', DEGRADED: 'Degraded', SUSPECTED: 'Suspected',
  DOWN: 'Down', RECOVERING: 'Recovering',
} as const;
export const priorities = { CRITICAL: 'Critical', STANDARD: 'Standard', LOW: 'Low' } as const;
export const statusLabels = { ACTIVE: 'Active', PAUSED: 'Paused', ARCHIVED: 'Archived' } as const;

export function MonitorHealth({ monitor, showLifecycle = false }: { monitor: Monitor; showLifecycle?: boolean }) {
  const inactive = monitor.status !== 'ACTIVE';
  const label = inactive && !showLifecycle ? statusLabels[monitor.status] : healthLabels[monitor.health];
  const tone = inactive && !showLifecycle ? 'unknown' : monitor.health.toLowerCase();
  return <><span className={`status-badge ${tone}`}><span aria-hidden="true">●</span> {label}</span>
    {monitor.isStale && <span className="stale-label">Stale</span>}</>;
}

export function CheckTime({ value, now }: { value: string | null; now?: number }) {
  if (value === null) return <span aria-label="Unavailable">—</span>;
  const date = new Date(value);
  if (now === undefined) return <time dateTime={value}>{date.toLocaleString()}</time>;
  const difference = date.getTime() - now;
  const seconds = Math.floor(Math.abs(difference) / 1000);
  const amount = seconds < 60 ? `${seconds}s`
    : seconds < 3600 ? `${Math.floor(seconds / 60)}m`
    : seconds < 86400 ? `${Math.floor(seconds / 3600)}h` : `${Math.floor(seconds / 86400)}d`;
  const relative = seconds === 0 ? 'Now' : difference < 0 ? `${amount} ago` : `in ${amount}`;
  return <time dateTime={value} aria-label={`${relative}, ${date.toLocaleString()}`}>{relative}</time>;
}

export function ReadError({ message, retry }: { message: string; retry: () => void }) {
  return <div className="read-error"><p role="alert">{message}</p>
    <button type="button" className="control compact" onClick={retry}>Retry</button></div>;
}

export function Pagination({ page, hasNext, label, onPage }: {
  page: number; hasNext: boolean; label: string; onPage: (page: number) => void;
}) {
  if (page === 1 && !hasNext) return null;
  return <nav className="pagination" aria-label={label}>
    <button type="button" className="control compact" disabled={page === 1} onClick={() => onPage(page - 1)}>Previous</button>
    <span>Page {page}</span>
    <button type="button" className="control compact" disabled={!hasNext} onClick={() => onPage(page + 1)}>Next</button>
  </nav>;
}

type Props = {
  monitors: List<Monitor>;
  selectedId?: string;
  now: number;
  onSelect?: (monitor: Monitor) => void;
  onPage: (page: number) => void;
  emptyMessage?: string;
};

export function MonitorTable({ monitors, selectedId, now, onSelect, onPage, emptyMessage }: Props) {
  const { data, meta } = monitors;
  const page = meta.page;
  const title = onSelect ? 'Monitor activity' : 'Monitor list';
  return (
    <section className="panel monitor-panel" aria-labelledby="activity-title">
      <div className="panel-heading">
        <h2 id="activity-title">{title}</h2>
        {data.length > 0 && <span className="page-indicator">Showing {(page - 1) * meta.limit + 1}–{(page - 1) * meta.limit + data.length}</span>}
      </div>
      {data.length > 0 ? (
        <div className="table-scroll monitor-table" role="region" aria-label={`${title} table`} tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th scope="col">Monitor</th>
                <th scope="col"><MetricHelp text="The latest known condition from scheduled checks. A stale result means an observation is overdue or a gap was recorded after the last result. Paused monitors are not currently scheduled.">Health</MetricHelp></th>
                {!onSelect && <th scope="col"><MetricHelp text="Active monitors are scheduled. Paused monitors retain their history. Archiving stops monitoring permanently and keeps past results.">Lifecycle</MetricHelp></th>}
                <th scope="col"><MetricHelp text="The monitor’s scheduling priority. Higher priority can move a monitor ahead when several checks are due.">Priority</MetricHelp></th>
                <th scope="col"><MetricHelp text="When the last completed scheduled check actually finished. A dash means Pulse has not recorded one yet. Manual checks do not change this time.">Last check</MetricHelp></th>
                <th scope="col"><MetricHelp text="When Pulse plans to start the next scheduled check. Actual start can vary. Paused monitors have no planned next check.">Next check</MetricHelp></th>
                <th scope="col">Details</th>
              </tr>
            </thead>
            <tbody>
              {data.map((monitor) => (
                  <tr key={monitor.id} className={onSelect ? `selectable-row ${selectedId === monitor.id ? 'selected-row' : ''}` : undefined}
                    onClick={onSelect && ((event) => {
                      if (event.target instanceof Element && !event.target.closest('a, button')) onSelect(monitor);
                    })}>
                    <td>{onSelect ? <button type="button" className="monitor-select" aria-pressed={selectedId === monitor.id}
                      onClick={() => onSelect(monitor)}>{monitor.name}</button> : monitor.name}</td>
                    <td><MonitorHealth monitor={monitor} showLifecycle={!onSelect} /></td>
                    {!onSelect && <td>{statusLabels[monitor.status]}</td>}
                    <td>{priorities[monitor.priority]}</td>
                    <td><CheckTime value={monitor.lastCheckAt} now={now} /></td>
                    <td><CheckTime value={monitor.nextCheckAt} now={now} /></td>
                    <td><a data-pulse-link href={`/monitors/${encodeURIComponent(monitor.id)}`}
                      aria-label={`Details for ${monitor.name}`}>Details</a></td>
                  </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="panel-message">{emptyMessage ?? (page === 1 ? 'No monitors yet.' : 'No monitors on this page.')}</p>}
      <Pagination label="Monitor pages" page={page} hasNext={meta.hasNext} onPage={onPage} />
    </section>
  );
}
