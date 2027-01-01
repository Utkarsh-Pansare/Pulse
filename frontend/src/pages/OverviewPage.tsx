import { useEffect, useState } from 'react';
import { LatencyChart } from '../components/LatencyChart';
import { MetricHelp, MetricHelpProvider } from '../components/MetricHelp';
import { MonitorTable, ReadError } from '../components/MonitorTable';
import { usePulseRead } from '../services/api';
import { incidentCauses, ranges } from '../services/types';
import type { Data, Incident, List, Monitor, MonitorAnalytics, Overview, Range } from '../services/types';

const numbers = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const incidentTime = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
});

type Metric = { label: string; value?: number | null; unit?: string; tone?: string; help: string };

export function OverviewPage({ refresh, onExpired }: { refresh: number; onExpired: () => void }) {
  const [range, setRange] = useState<Range>('24h');
  const [page, setPage] = useState(1);
  const [chosen, setChosen] = useState<Monitor>();
  const window = ranges[range];
  const overview = usePulseRead<Data<Overview>>(`/analytics/overview?range=${range}`, refresh, onExpired);
  const listing = usePulseRead<List<Monitor>>(`/monitors?page=${page}&limit=5`, refresh, onExpired);
  const incidents = usePulseRead<List<Incident>>('/incidents?state=OPEN&limit=1', refresh, onExpired);

  const totals = overview.latest?.data;
  const monitorPage = listing.latest;
  const monitors = monitorPage?.data;
  const first = monitors?.find(({ status }) => status === 'ACTIVE') ?? monitors?.[0];
  const selected = chosen ? (monitors?.find(({ id }) => id === chosen.id) ?? chosen) : first;
  useEffect(() => {
    if (!chosen && first) setChosen(first);
  }, [chosen, first]);

  const history = usePulseRead<Data<MonitorAnalytics>>(
    selected ? `/monitors/${selected.id}/analytics?range=${range}` : null, refresh, onExpired, selected?.id,
  );
  const incident = incidents.latest?.data[0];
  const listed = monitors?.find(({ id }) => id === incident?.monitorId);
  const featured = usePulseRead<Data<Monitor>>(incident && !listed && listing.state.status !== 'loading'
    ? `/monitors/${incident.monitorId}` : null, refresh, onExpired, incident?.monitorId);
  const affected = listed ?? featured.latest?.data;

  const scope = `for active monitors in this window (${window.label.toLowerCase()})`;
  const accountMetrics: Metric[] = [
    {
      label: 'Check success', value: totals?.metrics.successRatePct, unit: '%', tone: 'success',
      help: `The percentage of completed scheduled checks ${scope} that were healthy or degraded. Manual checks and missing observations are excluded. A dash means no completed checks.`,
    },
    {
      label: 'Completed checks', value: totals?.metrics.completedChecks,
      help: `Scheduled checks that finished ${scope}, including failures. Manual checks and missing observations are excluded.`,
    },
    {
      label: 'p95 latency', value: totals?.metrics.p95Ms, unit: 'ms',
      help: `At least 95% of sampled healthy and degraded scheduled responses ${scope} took this long or less. Failed, manual and missing checks are excluded. A dash means no eligible samples.`,
    },
    {
      label: 'Coverage gaps', value: totals?.metrics.gapCount,
      help: `Missing scheduled observations ${scope}. A gap means data is missing and does not establish downtime.`,
    },
    {
      label: 'Open incidents · now', value: totals?.openIncidentCount, tone: totals?.openIncidentCount ? 'danger' : undefined,
      help: 'Currently unresolved incidents across the account, including paused and recovering monitors. This count is independent of the selected time window.',
    },
  ];
  const activeCount = totals?.activeMonitorCount;
  const chartMessage = history.state.status === 'loading' ? <p className="panel-message" role="status">Loading response times…</p>
    : history.state.status === 'error' && !history.latest ? <ReadError message={history.state.message} retry={history.retry} />
    : !selected && listing.state.status === 'loading' ? <p className="panel-message" role="status">Loading monitors…</p>
    : !selected ? <p className="panel-message">{listing.state.status === 'error'
      ? 'Monitor list unavailable.' : 'Monitor history appears here when monitors are available.'}</p> : undefined;

  return (
    <MetricHelpProvider>
      <main className="dashboard">
        <div className="overview-heading">
          <div><h1>Overview</h1>
            <p className="subtitle">{activeCount === undefined ? 'Account snapshot' : `${numbers.format(activeCount)} active ${activeCount === 1 ? 'monitor' : 'monitors'}`}</p>
          </div>
          <div className="range-control">
            <select className="range-select" aria-label="Time window" value={range}
              onChange={(event) => setRange(event.target.value as Range)}>
              {Object.entries(ranges).map(([key, value]) => <option key={key} value={key}>{value.label}</option>)}
            </select>
            <span>Local time</span>
          </div>
        </div>

        <section className="panel metrics-strip" aria-label="Account metrics" aria-busy={overview.state.status === 'loading'}>
          {accountMetrics.map(({ label, value, unit, tone, help }) => (
            <div className="metric" key={label}>
              <div className="metric-label"><MetricHelp text={help}>{label}</MetricHelp></div>
              <div className={`metric-value ${tone ?? ''}`}>
                {value == null ? '—' : numbers.format(value)}
                {unit && value != null && <span className="metric-unit"> {unit}</span>}
              </div>
            </div>
          ))}
        </section>
        {overview.state.status === 'loading' && <p className="sr-only" role="status">Loading account metrics…</p>}
        {overview.state.status === 'error' && <ReadError message={overview.state.message} retry={overview.retry} />}
        {history.state.status === 'error' && history.latest && <ReadError message={history.state.message} retry={history.retry} />}

        <div className="overview-grid">
          <LatencyChart monitor={selected} options={monitors ?? []} windowLabel={window.label}
            bucketMinutes={window.bucketMinutes} history={history.latest?.data}
            fallback={chartMessage} onSelect={setChosen} />
          <section className="panel incident-panel" aria-labelledby="incident-title">
            <div className="panel-heading">
              <h2 id="incident-title">Open incident</h2>
              {incident && <span className={`status-badge ${incident.recoveryStartedAt ? 'recovering' : 'down'}`}>
                <span aria-hidden="true">●</span> {incident.recoveryStartedAt ? 'Recovering' : 'Down'}
              </span>}
            </div>
            {incidents.state.status === 'loading' && <p className="panel-message" role="status">Loading incidents…</p>}
            {incidents.state.status === 'error' && <ReadError message={incidents.state.message} retry={incidents.retry} />}
            {incidents.latest && !incident && <p className="panel-message">No open incidents.</p>}
            {incident && (
              <>
                <p className="incident-monitor">
                  <strong>{affected?.name ?? 'Affected monitor'}</strong>
                  {affected && <span>{affected.priority[0] + affected.priority.slice(1).toLowerCase()}
                    {affected.status === 'PAUSED' && ' · Paused'}</span>}
                </p>
                <a data-pulse-link href={`/incidents/${incident.id}`}>View timeline</a>
                {featured.state.status === 'error' && <ReadError message="Monitor details unavailable." retry={featured.retry} />}
                <ol className="incident-timeline">
                  {incident.recoveryStartedAt && <li>Recovery started
                    <time dateTime={incident.recoveryStartedAt}>{incidentTime.format(new Date(incident.recoveryStartedAt))}</time>
                  </li>}
                  <li>Outage confirmed
                    <time dateTime={incident.confirmedAt}>{incidentTime.format(new Date(incident.confirmedAt))} · {incidentCauses[incident.cause]}</time>
                  </li>
                  <li>First failed check
                    <time dateTime={incident.firstFailureAt}>{incidentTime.format(new Date(incident.firstFailureAt))}</time>
                  </li>
                </ol>
              </>
            )}
          </section>
        </div>
        {monitorPage && listing.state.status === 'error' && <ReadError message={listing.state.message} retry={listing.retry} />}
        {monitorPage ? <MonitorTable monitors={monitorPage} selectedId={selected?.id} onSelect={setChosen}
          onPage={setPage} now={totals ? Date.parse(totals.to) : Date.now()} /> : (
          <section className="panel monitor-panel">
            <h2>Monitor activity</h2>
            {listing.state.status === 'error' ? <ReadError message={listing.state.message} retry={listing.retry} />
              : <p className="panel-message" role="status">Loading monitor activity…</p>}
            {page > 1 && <button className="control compact" type="button" onClick={() => setPage((value) => value - 1)}>Previous</button>}
          </section>
        )}
      </main>
    </MetricHelpProvider>
  );
}
