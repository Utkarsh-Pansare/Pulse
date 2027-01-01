import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, monitorError } from '../services/api';
import { demoTargets } from '../demo/seed';
import type { MonitorDetail, MonitorSettings, Priority, SchedulingMode } from '../services/types';
import { priorities } from './MonitorTable';

export const schedulingLabels = { ADAPTIVE: 'Adaptive', FIXED: 'Fixed', PRIORITY: 'Priority' } as const;
export const normalSeconds = { CRITICAL: 5, STANDARD: 30, LOW: 60 } satisfies Record<Priority, number>;
const isDemo = import.meta.env.MODE === 'demo';

type Fields = Partial<MonitorSettings> & { url?: string };
type Props = {
  monitor?: MonitorDetail;
  onSave: (fields: Fields, signal: AbortSignal) => Promise<void>;
  onCancel: () => void;
  onExpired: () => void;
  onConflict?: () => void;
};

function validUrl(value: string) {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  return authority && !authority.includes('@') && !/[\s\x00-\x1f\x7f\\#]|%(?![\da-f]{2})/i.test(value)
    && URL.canParse(value);
}

export function MonitorForm({ monitor, onSave, onCancel, onExpired, onConflict }: Props) {
  const [name, setName] = useState(monitor?.name ?? '');
  const [url, setUrl] = useState(monitor?.url ?? '');
  const [priority, setPriority] = useState<Priority>(monitor?.priority ?? 'STANDARD');
  const [schedulingMode, setMode] = useState<SchedulingMode>(monitor?.schedulingMode ?? 'ADAPTIVE');
  const [threshold, setThreshold] = useState(String(monitor?.latencyThresholdMs ?? 500));
  const [notificationsEnabled, setNotifications] = useState(monitor?.notificationsEnabled ?? true);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const trimmedName = name.trim();
    const target = url.trim();
    const latencyThresholdMs = Number(threshold.trim());
    const errors: Record<string, string> = {};
    if (!trimmedName || [...trimmedName].length > 100 || trimmedName.includes('\0')) errors.name = 'Use 1 to 100 characters.';
    if (!monitor && !validUrl(target)) errors.url = 'Enter an absolute HTTP or HTTPS URL without credentials or a fragment.';
    if (!Number.isInteger(latencyThresholdMs) || latencyThresholdMs < 1 || latencyThresholdMs > 1999) {
      errors.latencyThresholdMs = 'Enter a whole number from 1 to 1999.';
    }
    setFields(errors);
    setMessage('');
    if (Object.keys(errors).length) return;

    const settings: Partial<MonitorSettings> = { name: trimmedName, priority, schedulingMode, latencyThresholdMs, notificationsEnabled };
    if (monitor) {
      for (const field of Object.keys(settings) as Array<keyof MonitorSettings>) {
        if (settings[field] === monitor[field]) delete settings[field];
      }
      if (!Object.keys(settings).length) {
        setMessage('No settings have changed.');
        return;
      }
    }
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    try {
      await onSave(monitor ? settings : { ...settings, url: target }, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError) {
        if (error.status === 401) { onExpired(); return; }
        setFields(error.fields ?? {});
        if (error.status === 409) onConflict?.();
      }
      setMessage(monitorError(error));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  const fieldProps = (key: string, hint?: string) => ({
    id: `monitor-${key}`,
    'aria-invalid': Boolean(fields[key]),
    'aria-describedby': [hint, fields[key] && `monitor-${key}-error`].filter(Boolean).join(' ') || undefined,
  });
  const fieldError = (key: string) => fields[key] && <p className="field-error" role="alert" id={`monitor-${key}-error`}>{fields[key]}</p>;

  return <section className="panel monitor-panel monitor-form" aria-labelledby="monitor-form-title">
    <h2 id="monitor-form-title">{monitor ? 'Edit monitor' : 'Create monitor'}</h2>
    <form noValidate onSubmit={submit}>
      {message && <p className="inline-error" role="alert">{message}</p>}
      <fieldset disabled={pending} className="form-grid">
        <div className="field">
          <label htmlFor="monitor-name">Name</label>
          <input {...fieldProps('name')} value={name} onChange={(event) => setName(event.target.value)} required />
          {fieldError('name')}
        </div>
        <div className="field">
          <label htmlFor="monitor-url">Endpoint URL</label>
          {isDemo && !monitor ? <select {...fieldProps('url', 'monitor-url-hint')} value={url}
            onChange={(event) => setUrl(event.target.value)} required>
            <option value="">Choose a fictional endpoint</option>
            {demoTargets.map((target) => <option key={target}>{target}</option>)}
          </select> : <input {...fieldProps('url', 'monitor-url-hint')} type="url" value={url}
            onChange={(event) => setUrl(event.target.value)} readOnly={Boolean(monitor)} required />}
          <p className="field-hint" id="monitor-url-hint">{isDemo && !monitor
            ? 'Demo endpoints are fictional. The browser never contacts them.'
            : 'The URL is permanent. Create a separate monitor for a different endpoint.'}</p>
          {fieldError('url')}
        </div>
        <div className="field">
          <label htmlFor="monitor-priority">Priority</label>
          <select {...fieldProps('priority')} value={priority} onChange={(event) => setPriority(event.target.value as Priority)}>
            {Object.entries(priorities).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          {fieldError('priority')}
        </div>
        <div className="field">
          <label htmlFor="monitor-schedulingMode">Scheduling mode</label>
          <select {...fieldProps('schedulingMode')} value={schedulingMode} onChange={(event) => setMode(event.target.value as SchedulingMode)}>
            {Object.entries(schedulingLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          {fieldError('schedulingMode')}
        </div>
        <div className="field">
          <label htmlFor="monitor-latencyThresholdMs">Latency threshold (ms)</label>
          <input {...fieldProps('latencyThresholdMs', 'monitor-threshold-hint')} type="number" min="1" max="1999" step="1"
            value={threshold} onChange={(event) => setThreshold(event.target.value)} required />
          <p className="field-hint" id="monitor-threshold-hint">Successful responses slower than this count as degraded.</p>
          {fieldError('latencyThresholdMs')}
        </div>
        <div className="field">
          <label className="check-setting" htmlFor="monitor-notificationsEnabled">
            <input {...fieldProps('notificationsEnabled')} type="checkbox" checked={notificationsEnabled}
              onChange={(event) => setNotifications(event.target.checked)} /> Incident notifications
          </label>
          {fieldError('notificationsEnabled')}
        </div>
        <div className="form-full form-summary" aria-live="polite">
          <strong>Base interval {normalSeconds[priority]} seconds</strong>
          <p>Adaptive mode can space out checks after ten healthy results. A degraded result restores normal timing.</p>
          <p>GET · 2-second timeout · 2xx responses accepted</p>
        </div>
        <div className="form-full action-row">
          <button className="control primary" type="submit">{pending ? 'Saving…' : monitor ? 'Save changes' : 'Create monitor'}</button>
          <button className="control" type="button" onClick={onCancel}>Cancel</button>
        </div>
      </fieldset>
    </form>
  </section>;
}
