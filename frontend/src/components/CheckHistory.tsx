import { useState } from 'react';
import { useManualCheck } from '../hooks/useManualCheck';
import { usePulseRead } from '../services/api';
import type { Check, CheckKind, CheckOutcome, List, Range } from '../services/types';
import { MetricHelp } from './MetricHelp';
import { CheckTime, Pagination, ReadError } from './MonitorTable';

const kinds = { SCHEDULED: 'Scheduled', MANUAL: 'Manual' } satisfies Record<CheckKind, string>;
const outcomes = { HEALTHY: 'Healthy', DEGRADED: 'Degraded', FAILED: 'Failed', GAP: 'Gap' } satisfies Record<CheckOutcome, string>;
const errors: Record<string, string> = {
  HTTP_STATUS: 'Unexpected HTTP status', TIMEOUT: 'Request timed out', DNS: 'DNS lookup failed',
  CONNECTION: 'Connection failed', MISSED: 'Observation missed', WORKER_LOST: 'Worker interrupted',
  INTERRUPTED: 'Check interrupted',
};

function Duration({ value }: { value: number | null }) {
  return value === null ? <span aria-label="Unavailable">—</span> : <>{value} ms</>;
}

function Outcome({ value }: { value: CheckOutcome }) {
  const tone = value === 'FAILED' ? 'down' : value.toLowerCase();
  return <span className={`status-badge ${tone}`}><span aria-hidden="true">●</span> {outcomes[value]}</span>;
}

function checkError(value: string | null) {
  return value === null ? '—' : errors[value] ?? value;
}

export function CheckHistory({ id, active, range, page, refresh, onPage, onExpired }: {
  id: string; active: boolean; range: Range; page: number; refresh: number;
  onPage: (page: number) => void; onExpired: () => void;
}) {
  const [kind, setKind] = useState('');
  const [outcome, setOutcome] = useState('');
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const query = new URLSearchParams({ page: String(page), limit: '20', range });
  if (kind) query.set('kind', kind);
  if (outcome) query.set('outcome', outcome);
  const history = usePulseRead<List<Check>>(`/monitors/${id}/checks?${query}`, refresh + historyRefresh, onExpired, id);
  const manual = useManualCheck(id, active, onExpired, () => setHistoryRefresh((value) => value + 1));
  const { state } = manual;
  const check = state.status === 'complete' ? state.check : undefined;
  const list = history.latest;

  return <section className="panel monitor-panel check-history" aria-labelledby="check-history-title">
    <div className="panel-heading management-heading">
      <div><h2 id="check-history-title">Check history</h2>
        <p className="subtitle">Manual checks are separate from scheduled health and analytics. A gap means no observation was recorded.</p>
      </div>
      <div className="action-row">
        {state.status === 'waiting' && <button className="control compact" type="button" onClick={manual.checkStatus}>Check status</button>}
        {active && state.status !== 'waiting' && <button className="control primary compact" type="button"
          disabled={state.status === 'submitting' || state.status === 'polling' || state.status === 'cooldown'}
          onClick={() => void manual.runCheck()}>Run check</button>}
      </div>
    </div>
    {state.status === 'submitting' && <p role="status" className="panel-message">Requesting a manual check…</p>}
    {state.status === 'polling' && <p role="status" className="panel-message">
      {state.run.receipt.state === 'PENDING' ? 'Manual check pending…' : 'Manual check running…'}</p>}
    {state.status === 'waiting' && <p role="status" className="panel-message">{state.message}</p>}
    {(state.status === 'error' || state.status === 'cooldown') && <p role="alert" className="inline-error">{state.message}</p>}
    {check && <div className="manual-result" role="status" aria-label="Manual check result">
      <strong>{check.outcome === 'GAP' ? 'Manual check ended without an observation.' : 'Manual check finished.'}</strong>
      <Outcome value={check.outcome} />
      <span><CheckTime value={check.finishedAt} /></span>
      {check.durationMs !== null && <span><Duration value={check.durationMs} /></span>}
      {check.httpStatus !== null && <span>HTTP {check.httpStatus}</span>}
      {check.errorKind !== null && <span>{checkError(check.errorKind)}</span>}
    </div>}
    <div className="filter-row history-filters" role="group" aria-label="Check history filters">
      <label>Kind<select className="range-select" value={kind} onChange={(event) => { setKind(event.target.value); onPage(1); }}>
        <option value="">Any</option>
        {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Outcome<select className="range-select" value={outcome} onChange={(event) => { setOutcome(event.target.value); onPage(1); }}>
        <option value="">Any</option>
        {Object.entries(outcomes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
    </div>
    {history.state.status === 'error' && <ReadError message={history.state.message} retry={history.retry} />}
    {history.state.status === 'loading' && <p className="panel-message" role="status">Loading check history…</p>}
    {list && (list.data.length ? <div className="table-scroll history-table" role="region" aria-label="Check results" tabIndex={0}>
      <table>
        <thead><tr>
          <th scope="col"><MetricHelp text="The local time when the observation finished or a gap was recorded.">Finished</MetricHelp></th>
          <th scope="col"><MetricHelp text="Scheduled checks feed monitor health and analytics. Manual checks are separate requests for a point-in-time result.">Kind</MetricHelp></th>
          <th scope="col"><MetricHelp text="The outcome of this observation. A gap means the check did not yield an observation and is not evidence of an outage.">Outcome</MetricHelp></th>
          <th scope="col"><MetricHelp text="The elapsed time of this observation in milliseconds. A dash means Pulse could not measure a duration.">Duration</MetricHelp></th>
          <th scope="col"><MetricHelp text="The response status reported by the endpoint. A dash means no response status was recorded.">HTTP status</MetricHelp></th>
          <th scope="col">Error</th>
        </tr></thead>
        <tbody>{list.data.map((row) => <tr key={row.runId}>
          <td><CheckTime value={row.finishedAt} /></td>
          <td>{row.kind === 'MANUAL' ? <span className="status-badge recovering">Manual</span> : kinds[row.kind]}</td>
          <td><Outcome value={row.outcome} /></td>
          <td><Duration value={row.durationMs} /></td>
          <td>{row.httpStatus ?? '—'}</td>
          <td>{checkError(row.errorKind)}</td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="panel-message">{kind || outcome ? 'No checks match these filters.' : 'No checks in this window.'}</p>)}
    {list ? <Pagination label="Check history pages" page={list.meta.page} hasNext={list.meta.hasNext} onPage={onPage} />
      : page > 1 && <button className="control compact" type="button" onClick={() => onPage(page - 1)}>Previous</button>}
  </section>;
}
