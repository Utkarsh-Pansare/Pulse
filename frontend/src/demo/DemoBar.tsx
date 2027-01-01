import { useSyncExternalStore } from 'react';
import { healthLabels } from '../components/MonitorTable';
import { ThemeToggle } from '../components/ThemeToggle';
import { identityId } from './seed';
import { demoStore } from './store';

export function DemoBar({ onReset }: { onReset: () => void }) {
  const store = demoStore();
  const { clock, transition } = useSyncExternalStore(store.subscribe, store.snapshot);
  const identity = store.monitor(identityId)!;
  const down = identity.health === 'DOWN';

  return <section className="demo-bar" aria-label="Interactive demo">
    <div>
      <strong>Interactive demo · Simulated data</strong>
      <p>Changes stay in this tab. No requests or emails are sent by the simulation.</p>
      <p className="demo-clock">Snapshot <time dateTime={new Date(clock).toISOString()}>{new Date(clock).toLocaleString()}</time></p>
    </div>
    <div className="demo-actions">
      <span role="status">Identity API · {identity.status === 'ACTIVE' ? healthLabels[identity.health] : identity.status === 'PAUSED' ? 'Paused' : 'Archived'}</span>
      <button type="button" className="control primary compact" onClick={store.outage}
        disabled={transition !== null || identity.status !== 'ACTIVE'}>
        {transition === 'confirm' ? 'Confirming outage…' : transition === 'resolve' ? 'Confirming recovery…'
          : down ? 'Restore service' : 'Simulate outage'}
      </button>
      <button type="button" className="control compact" onClick={onReset}>Reset demo</button>
    </div>
  </section>;
}

export function DemoSettings({ onReset }: { onReset: () => void }) {
  return <main className="dashboard management-page">
    <div><h1>Settings</h1><p className="subtitle">Manage this browser’s demo experience.</p></div>
    <section className="panel monitor-panel">
      <h2>Appearance</h2>
      <p className="subtitle">The dashboard and Pulse Lab share your theme preference.</p>
      <ThemeToggle />
    </section>
    <section className="panel monitor-panel">
      <h2>Demo data</h2>
      <p className="subtitle">Reset returns this tab to its original fictional monitors, incidents, and history.</p>
      <button type="button" className="control" onClick={onReset}>Reset demo data</button>
    </section>
  </main>;
}
