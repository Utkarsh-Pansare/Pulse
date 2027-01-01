import type { ReactNode } from 'react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { Monitor, MonitorAnalytics } from '../services/types';
import { MetricHelp } from './MetricHelp';

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const calendar = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const exact = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});

function intervalLabel(minutes: number) {
  if (minutes < 60) return `${minutes}-minute intervals`;
  const hours = minutes / 60;
  return `${hours}-hour intervals`;
}

type Props = {
  monitor?: Monitor;
  options: Monitor[];
  windowLabel: string;
  bucketMinutes: number;
  history?: MonitorAnalytics;
  fallback?: ReactNode;
  onSelect?: (monitor: Monitor) => void;
};

export function LatencyChart({ monitor, options, windowLabel, bucketMinutes, history, fallback, onSelect }: Props) {
  const series = history?.buckets.map((bucket) => ({
    time: Date.parse(bucket.from), to: Date.parse(bucket.to), ...bucket.metrics,
  })) ?? [];
  const hasSamples = series.some(({ p50Ms, p95Ms }) => p50Ms !== null || p95Ms !== null);
  const width = series.length ? (series[0].to - series[0].time) / 60_000 : bucketMinutes;
  const interval = intervalLabel(width);
  const noSamples = hasSamples ? '' : ' A gap means no eligible latency samples were recorded.';
  const scope = `for each interval of ${windowLabel.toLowerCase()}`;
  const from = history ? Date.parse(history.from) : 0;
  const to = history ? Date.parse(history.to) : 0;
  const ticks = series.length > 0 ? [
    ...[0, 1, 2, 3].map((quarter) => series[Math.floor(quarter * series.length / 4)].time), to,
  ] : [];
  const dateTicks = (to - from) > 86_400_000;
  const choices = monitor && !options.some((option) => option.id === monitor.id) ? [monitor, ...options] : options;

  return (
    <section className="panel chart-panel" aria-labelledby="response-title">
      <div className="panel-heading chart-heading">
        <h2 id="response-title">
          <MetricHelp text={`How long the selected monitor took to return headers, summarized in ${interval} during the selected window (${windowLabel.toLowerCase()}). Includes healthy and degraded scheduled results only.${noSamples}`}>Response time</MetricHelp>
        </h2>
        <div className="legend" aria-label="Chart legend">
          <div className="legend-entry"><span className="legend-line p50" aria-hidden="true" />
            <MetricHelp text={`The median latency ${scope}. Half of the sampled healthy and degraded scheduled responses took this long or less.${noSamples}`}>p50</MetricHelp></div>
          <div className="legend-entry"><span className="legend-line p95" aria-hidden="true" />
            <MetricHelp text={`The threshold ${scope}. At least 95% of sampled healthy and degraded scheduled responses took this long or less.${noSamples}`}>p95</MetricHelp></div>
        </div>
      </div>
      <div className="chart-caption">
        {monitor && (onSelect ? (
          <select className="monitor-picker" aria-label="Chart monitor" value={monitor.id} onChange={(event) => {
            const choice = choices.find(({ id }) => id === event.target.value);
            if (choice) onSelect(choice);
          }}>
            {choices.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        ) : <span>{monitor.name}</span>)}
        {monitor && <span className="caption-divider" aria-hidden="true">·</span>}
        <span>{interval}</span>
      </div>
      <div className="chart-body">
        {fallback ?? (hasSamples ? (
          <ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 640, height: 184 }}>
            <LineChart data={series} accessibilityLayer margin={{ top: 10, right: 22, bottom: 2, left: 0 }}>
              <CartesianGrid vertical={false} stroke="var(--line)" strokeDasharray="4 3" />
              <XAxis dataKey="time" type="number" domain={[from, to]} ticks={ticks} minTickGap={16}
                tickFormatter={(value: number) => (dateTicks ? calendar : clock).format(value)}
                tick={{ fill: 'var(--muted)', fontSize: 11 }} tickLine={false} axisLine={false} />
              <YAxis allowDecimals={false} width={52} domain={[0, 'auto']} tickFormatter={(value: number) => `${value} ms`}
                tick={{ fill: 'var(--muted)', fontSize: 11 }} tickLine={false} axisLine={false} />
              <Tooltip filterNull={false} cursor={{ stroke: 'var(--accent)', strokeDasharray: '3 4' }}
                content={({ active, label }) => {
                  const bucket = series.find(({ time }) => time === Number(label));
                  if (!active || !bucket) return null;
                  const value = (ms: number | null) => ms === null ? '—' : `${ms} ms`;
                  return <div className="chart-tooltip">
                    <div>{exact.formatRange(bucket.time, bucket.to)}</div>
                    <dl><dt><span className="legend-line p50" /> p50</dt><dd>{value(bucket.p50Ms)}</dd>
                      <dt><span className="legend-line p95" /> p95</dt><dd>{value(bucket.p95Ms)}</dd></dl>
                  </div>;
                }} />
              <Line type="linear" name="p95" dataKey="p95Ms" connectNulls={false} isAnimationActive={false}
                stroke="var(--chart-p95)" strokeWidth={2.4} dot={{ r: 1.5, strokeWidth: 0, fill: 'var(--chart-p95)' }} />
              <Line type="linear" name="p50" dataKey="p50Ms" connectNulls={false} isAnimationActive={false}
                stroke="var(--accent)" strokeWidth={2.2} strokeDasharray="6 4" dot={{ r: 1.5, strokeWidth: 0, fill: 'var(--accent)' }} />
            </LineChart>
          </ResponsiveContainer>
        ) : <p className="panel-message">{monitor ? 'No latency observations in this window.' : 'No monitor selected.'}</p>)}
      </div>
    </section>
  );
}
