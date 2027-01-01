import { MetricHelp, MetricHelpProvider } from '../components/MetricHelp';
import { CheckTime, Pagination, ReadError } from '../components/MonitorTable';
import { usePulseRead } from '../services/api';
import { isUuid } from '../services/types';
import type { List, Notification } from '../services/types';
import { historyPage, historySearch, ReferenceLink } from './IncidentsPage';

const states = {
  PENDING: { label: 'Pending', tone: 'unknown' },
  SENDING: { label: 'Sending', tone: 'recovering' },
  SENT: { label: 'Sent', tone: 'healthy' },
  FAILED: { label: 'Failed', tone: 'down' },
} satisfies Record<Notification['state'], { label: string; tone: string }>;

export function NotificationsPage({ search, refresh, onExpired, onFilter }: {
  search: string; refresh: number; onExpired: () => void; onFilter: (query: string) => void;
}) {
  const filter = new URLSearchParams(search);
  const state = filter.get('state');
  const incidentId = filter.get('incidentId');
  const page = historyPage(filter.get('page'));
  const query = new URLSearchParams({ page: String(page), limit: '20' });
  if (state && Object.hasOwn(states, state)) query.set('state', state);
  if (isUuid(incidentId)) query.set('incidentId', incidentId);
  const result = usePulseRead<List<Notification>>(`/notifications?${query}`, refresh, onExpired);
  const list = result.latest;

  function select(key: string, value: string) {
    if (key !== 'page') filter.delete('page');
    if (value) filter.set(key, value);
    else filter.delete(key);
    onFilter(historySearch(filter));
  }

  return <MetricHelpProvider><main className="dashboard management-page">
    <div><h1>Notifications</h1><p className="subtitle">Incident email history. Times are local.</p></div>
    <div className="filter-row" role="group" aria-label="Notification filters">
      <label>State<select className="range-select" value={query.get('state') ?? ''} onChange={(event) => select('state', event.target.value)}>
        <option value="">All states</option>
        {Object.entries(states).map(([key, { label }]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      {isUuid(incidentId) && <><ReferenceLink id={incidentId} resource="incidents" />
        <button className="control compact" type="button" onClick={() => select('incidentId', '')}>Clear incident filter</button></>}
    </div>
    <section className="panel monitor-panel" aria-label="Email history">
      {result.state.status === 'error' && <ReadError message={result.state.message} retry={result.retry} />}
      {!list && result.state.status === 'loading' && <p role="status" className="panel-message">Loading email history…</p>}
      {list && (list.data.length ? <div className="table-scroll history-table" tabIndex={0} role="region" aria-label="Email history table">
        <table><thead><tr>
          <th scope="col">Email</th><th scope="col">Incident</th>
          <th scope="col"><MetricHelp text="Pending is queued, Sending is in progress, and Failed means delivery attempts stopped. Sent means the SMTP server accepted the message. It does not confirm inbox delivery.">State</MetricHelp></th>
          <th scope="col"><MetricHelp text="The number of delivery attempts Pulse has started, including the current attempt.">Attempts</MetricHelp></th>
          <th scope="col">Created</th>
          <th scope="col"><MetricHelp text="The next planned delivery attempt when a message is waiting. A dash means no attempt is scheduled.">Next attempt</MetricHelp></th>
          <th scope="col"><MetricHelp text="When the SMTP server accepted the message. A dash means acceptance was not recorded.">Sent</MetricHelp></th>
        </tr></thead><tbody>{list.data.map((notification) => <tr key={notification.id}>
          <td>{notification.eventType === 'OPENED' ? 'Outage opened' : 'Incident resolved'}</td>
          <td><ReferenceLink id={notification.incidentId} resource="incidents" /></td>
          <td><span className={`status-badge ${states[notification.state].tone}`}><span aria-hidden="true">●</span> {states[notification.state].label}</span></td>
          <td>{notification.attempts}</td>
          <td><CheckTime value={notification.createdAt} /></td><td><CheckTime value={notification.nextAttemptAt} /></td>
          <td><CheckTime value={notification.sentAt} /></td>
        </tr>)}</tbody></table>
      </div> : <p className="panel-message">No email records to show.</p>)}
      <Pagination label="Notification pages" page={page} hasNext={list?.meta.hasNext ?? false}
        onPage={(next) => select('page', next === 1 ? '' : String(next))} />
    </section>
  </main></MetricHelpProvider>;
}
