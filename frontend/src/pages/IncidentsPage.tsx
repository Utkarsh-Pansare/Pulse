import { MetricHelp, MetricHelpProvider } from '../components/MetricHelp';
import { CheckTime, Pagination, ReadError } from '../components/MonitorTable';
import { usePulseRead } from '../services/api';
import { incidentCauses, isUuid } from '../services/types';
import type { Data, Incident, IncidentDetail, IncidentEvent, List } from '../services/types';

const events: Record<IncidentEvent['eventType'], { label: string; help: string }> = {
  OPENED: { label: 'Outage confirmed', help: 'Scheduled checks confirmed the outage and opened this incident.' },
  RECOVERING: { label: 'Recovery started', help: 'A healthy scheduled observation started a recovery attempt.' },
  RECOVERY_FAILED: { label: 'Recovery failed', help: 'A subsequent observation interrupted the recovery. The incident stayed open.' },
  RESOLVED: { label: 'Incident resolved', help: 'Consecutive healthy scheduled observations confirmed recovery.' },
};

export function ReferenceLink({ id, resource }: { id: string; resource: 'incidents' | 'monitors' }) {
  const label = resource === 'incidents' ? 'Incident' : 'Monitor';
  return <a data-pulse-link href={`/${resource}/${id}`} aria-label={`${label} ${id}`}>{label} {id.slice(0, 8)}</a>;
}

function IncidentStatus({ incident }: { incident: Incident }) {
  const recovering = incident.resolvedAt === null && incident.recoveryStartedAt !== null;
  const open = incident.resolvedAt === null;
  return <span className={`status-badge ${open ? recovering ? 'recovering' : 'down' : 'healthy'}`}>
    <span aria-hidden="true">●</span> {open ? recovering ? 'Open · Recovering' : 'Open' : 'Resolved'}
  </span>;
}

export function historySearch(params: URLSearchParams) {
  return params.size ? `?${params}` : '';
}

export function historyPage(value: string | null) {
  const page = Number(value);
  return value && /^\d+$/.test(value) && Number.isSafeInteger(page) && page >= 1 ? page : 1;
}

type Common = { search: string; refresh: number; onExpired: () => void };

function IncidentList({ search, refresh, onExpired, onFilter }: Common & { onFilter: (query: string) => void }) {
  const filter = new URLSearchParams(search);
  const state = filter.get('state');
  const monitorId = filter.get('monitorId');
  const page = historyPage(filter.get('page'));
  const query = new URLSearchParams({ page: String(page), limit: '20' });
  if (state === 'OPEN' || state === 'RESOLVED') query.set('state', state);
  if (isUuid(monitorId)) query.set('monitorId', monitorId);
  const result = usePulseRead<List<Incident>>(`/incidents?${query}`, refresh, onExpired, isUuid(monitorId) ? monitorId : undefined);
  const list = result.latest;

  function select(key: string, value: string) {
    if (key !== 'page') filter.delete('page');
    if (value) filter.set(key, value);
    else filter.delete(key);
    onFilter(historySearch(filter));
  }

  return <main className="dashboard management-page">
    <div><h1>Incidents</h1><p className="subtitle">Confirmed outages and recovery history. Times are local.</p></div>
    <div className="filter-row" role="group" aria-label="Incident filters">
      <label>State<select className="range-select" value={query.get('state') ?? ''} onChange={(event) => select('state', event.target.value)}>
        <option value="">All states</option><option value="OPEN">Open</option><option value="RESOLVED">Resolved</option>
      </select></label>
      {isUuid(monitorId) && <><ReferenceLink resource="monitors" id={monitorId} />
        <button className="control compact" type="button" onClick={() => select('monitorId', '')}>Clear monitor filter</button></>}
    </div>
    <section className="panel monitor-panel" aria-label="Incident history">
      {result.state.status === 'error' && <ReadError message={result.state.message} retry={result.retry} />}
      {!list && result.state.status === 'loading' && <p role="status" className="panel-message">Loading incidents…</p>}
      {list && (list.data.length ? <div className="table-scroll history-table" tabIndex={0} role="region" aria-label="Incidents table">
        <table><thead><tr>
          <th scope="col">Incident</th><th scope="col">Monitor</th><th scope="col">Cause</th>
          <th scope="col"><MetricHelp text="Open incidents include recovery attempts. An incident is resolved when recovery is confirmed.">State</MetricHelp></th>
          <th scope="col">Confirmed</th><th scope="col">Resolved</th>
        </tr></thead><tbody>{list.data.map((incident) => <tr key={incident.id}>
          <td><a data-pulse-link href={`/incidents/${incident.id}${historySearch(filter)}`} aria-label={`Incident ${incident.id}`}>
            Incident {incident.id.slice(0, 8)}
          </a></td>
          <td><ReferenceLink resource="monitors" id={incident.monitorId} /></td>
          <td>{incidentCauses[incident.cause]}</td><td><IncidentStatus incident={incident} /></td>
          <td><CheckTime value={incident.confirmedAt} /></td><td><CheckTime value={incident.resolvedAt} /></td>
        </tr>)}</tbody></table>
      </div> : <p className="panel-message">{query.has('state') || query.has('monitorId') ? 'No incidents match these filters.' : 'No incidents to show.'}</p>)}
      <Pagination label="Incident pages" page={page} hasNext={list?.meta.hasNext ?? false}
        onPage={(next) => select('page', next === 1 ? '' : String(next))} />
    </section>
  </main>;
}

function IncidentTimeline({ id, search, refresh, onExpired }: Common & { id: string }) {
  const valid = isUuid(id);
  const result = usePulseRead<Data<IncidentDetail>>(valid ? `/incidents/${id}` : null, refresh, onExpired,
    (latest) => latest?.data.monitorId);
  const unavailable = !valid || result.state.status === 'error' && result.state.statusCode === 404;
  const incident = unavailable ? undefined : result.latest?.data;
  return <main className="dashboard management-page">
    <a className="back-link" data-pulse-link href={`/incidents${search ? `?${search}` : ''}`}>← Incidents</a>
    {unavailable ? <section className="panel monitor-panel"><h1>Incident unavailable</h1>
      <p className="panel-message">This incident could not be opened.</p></section> : <>
      {!incident && result.state.status === 'loading' && <p role="status" className="panel-message">Loading incident…</p>}
      {result.state.status === 'error' && <ReadError message={result.state.message} retry={result.retry} />}
      {incident && <>
        <div className="overview-heading management-heading">
          <div><h1>Incident timeline</h1><p className="subtitle">{incidentCauses[incident.cause]} · Local time</p></div>
          <IncidentStatus incident={incident} />
        </div>
        <section className="panel monitor-panel" aria-label="Incident summary">
          <div className="action-row">
            <ReferenceLink resource="monitors" id={incident.monitorId} />
            <a data-pulse-link href={`/notifications?incidentId=${incident.id}`}>View email history</a>
          </div>
          <dl className="settings-grid">
            <div><dt><MetricHelp text="When the first failed scheduled observation finished, before Pulse confirmed the outage.">First failure</MetricHelp></dt>
              <dd><CheckTime value={incident.firstFailureAt} /></dd></div>
            <div><dt><MetricHelp text="When another failed scheduled observation confirmed the outage and opened the incident.">Confirmed</MetricHelp></dt>
              <dd><CheckTime value={incident.confirmedAt} /></dd></div>
            <div><dt><MetricHelp text="When the current or final recovery attempt began. Earlier attempts appear on the timeline.">Recovery started</MetricHelp></dt>
              <dd><CheckTime value={incident.recoveryStartedAt} /></dd></div>
            <div><dt><MetricHelp text="When Pulse confirmed recovery. A dash means the incident is still open.">Resolved</MetricHelp></dt>
              <dd><CheckTime value={incident.resolvedAt} /></dd></div>
          </dl>
        </section>
        <section className="panel monitor-panel" aria-labelledby="timeline-heading">
          <h2 id="timeline-heading">Incident events</h2>
          {incident.events.length ? <ol className="incident-timeline full-timeline" aria-label="Incident events">
            {incident.events.map((event) => <li key={event.id} data-event={event.eventType}>
              <MetricHelp text={events[event.eventType].help}>{events[event.eventType].label}</MetricHelp>
              <CheckTime value={event.occurredAt} />
            </li>)}
          </ol> : <p className="panel-message">No timeline events recorded.</p>}
        </section>
      </>}
    </>}
  </main>;
}

export function IncidentsPage(props: Common & { id?: string; onFilter: (query: string) => void }) {
  return <MetricHelpProvider>{props.id ? <IncidentTimeline {...props} id={props.id} /> : <IncidentList {...props} />}</MetricHelpProvider>;
}
