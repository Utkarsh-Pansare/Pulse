import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ThemeToggle } from '../components/ThemeToggle';
import { Heartbeat } from '../lab/Heartbeat';
import { SystemMap, type Paint } from '../lab/SystemMap';
import { amber, buildScenario, mint, parts, red, scenarios } from '../lab/scenarios';
import '../lab/lab.css';

const titles = ['Take an API offline.', 'Test a false alarm.', 'Slow down an API.', 'Stop a worker mid-check.',
  'Lose a job in transit.', 'Interrupt an email alert.'];
const actions = ['Trigger outage', 'Fail once', 'Slow the API', 'Crash worker', 'Lose queued job', 'Delay email'];
const icons = {
  play: 'M6 4L20 12L6 20Z', pause: 'M8 5v14M16 5v14', reset: 'M3 4v6h6M3 10a9 9 0 1 1 1 7',
  prev: 'M16 5l-7 7 7 7M5 5v14', next: 'M8 5l7 7-7 7M19 5v14',
};
const stepMs = 2700;
const motionQuery = '(prefers-reduced-motion: reduce)';
const time = (seconds: number) => `00:${String(seconds).padStart(2, '0')}`;

function Icon({ name }: { name: keyof typeof icons }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"
    strokeLinecap="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

type Playback = { mode: number; at: number; running: boolean; guided: boolean; flaky: boolean; decidedThrough: number };
const initial: Playback = { mode: 0, at: 0, running: false, guided: false, flaky: false, decidedThrough: -1 };

export function PulseLabPage({ returnTo }: { returnTo?: string }) {
  const title = returnTo ? 'Pulse Lab · Inside an incident' : 'Pulse Lab · Interactive uptime monitoring demo';
  const [playback, setPlayback] = useState(initial);
  const { mode, at, running, guided, flaky, decidedThrough } = playback;
  const [speed, setSpeed] = useState(1);
  const [engineering, setEngineering] = useState(false);
  const [inbox, setInbox] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [inView, setInView] = useState(true);
  const [mapOnscreen, setMapOnscreen] = useState(true);
  const [heartbeatOnscreen, setHeartbeatOnscreen] = useState(true);
  const [reduced, setReduced] = useState(() => window.matchMedia?.(motionQuery).matches ?? false);
  const steps = useMemo(() => buildScenario(mode, flaky), [mode, flaky]);
  const step = steps[at];
  const end = at === steps.length - 1;
  const lab = useRef<HTMLDivElement>(null);
  const mapArea = useRef<HTMLDivElement>(null);
  const telemetry = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<SVGGElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const map = useRef<Paint>(null);
  const heartbeat = useRef<Paint>(null);
  const progress = useRef(0);
  const lastFrame = useRef<number | null>(null);

  useEffect(() => {
    const previousTitle = document.title;
    document.title = title;
    const visibility = () => setVisible(!document.hidden);
    const media = window.matchMedia?.(motionQuery);
    const motion = () => setReduced(media?.matches ?? false);
    document.addEventListener('visibilitychange', visibility);
    media?.addEventListener('change', motion);
    const observer = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.target === lab.current) setInView(entry.isIntersecting);
        if (entry.target === mapArea.current) setMapOnscreen(entry.isIntersecting);
        if (entry.target === telemetry.current) setHeartbeatOnscreen(entry.isIntersecting);
      }
    });
    for (const node of [lab.current, mapArea.current, telemetry.current]) if (node) observer?.observe(node);
    return () => {
      document.title = previousTitle;
      document.removeEventListener('visibilitychange', visibility);
      media?.removeEventListener('change', motion);
      observer?.disconnect();
    };
  }, [title]);

  useEffect(() => {
    let frame: number | undefined;
    let previous = lastFrame.current ?? performance.now();
    const paint = () => {
      const clock = at * stepMs + progress.current;
      const fraction = Math.min(progress.current / stepMs, 1);
      if (mapOnscreen) map.current?.(clock, fraction, reduced);
      if (heartbeatOnscreen) heartbeat.current?.(clock, fraction, reduced);
    };
    function tick(now: number) {
      progress.current += Math.max(0, now - previous) * speed;
      previous = now;
      lastFrame.current = now;
      if (!reduced) paint();
      if (running && progress.current >= stepMs) {
        if (step.branch && !guided) {
          setPlayback({ ...playback, running: false });
        } else {
          const next = at + 1;
          progress.current = next === steps.length - 1 ? stepMs : progress.current - stepMs;
          setPlayback({ ...playback, at: next, running: next !== steps.length - 1,
            decidedThrough: step.branch ? at : decidedThrough });
        }
        return;
      }
      frame = requestAnimationFrame(tick);
    }
    paint();
    if (visible && inView && selected === null && (running || at === 0 && !reduced && (mapOnscreen || heartbeatOnscreen))) {
      frame = requestAnimationFrame(tick);
    } else lastFrame.current = null;
    return () => { if (frame !== undefined) cancelAnimationFrame(frame); };
  }, [playback, at, decidedThrough, guided, heartbeatOnscreen, inView, mapOnscreen, reduced, running, selected, speed, step, steps.length, visible]);

  useEffect(() => {
    if (feed.current) feed.current.scrollTop = 0;
  }, [mode, at, inbox]);

  useEffect(() => {
    const node = dialog.current;
    if (selected === null || !node) return;
    if (!node.open && typeof node.showModal === 'function') node.showModal();
    else if (!node.open) node.setAttribute('open', '');
  }, [selected]);

  function load(mode: number, play = false, tour = false, failed = false) {
    lastFrame.current = null;
    progress.current = 0;
    setInbox(false);
    setPlayback({ ...initial, mode, at: play ? 1 : 0, running: play, guided: tour, flaky: failed });
  }

  const unanswered = steps.findIndex((snapshot, index) => snapshot.branch && index > decidedThrough);
  function move(index: number) {
    const limit = unanswered < 0 ? steps.length - 1 : unanswered;
    const next = Math.max(0, Math.min(index, limit));
    if (next === at && index !== at) return;
    lastFrame.current = null;
    progress.current = next ? stepMs : 0;
    setPlayback({ ...playback, at: next, running: false, guided: false });
  }

  function choose(failed: boolean) {
    lastFrame.current = null;
    progress.current = 0;
    setPlayback({ ...playback, at: at + 1, running: true, guided: false,
      flaky: step.branch === 'choose' ? failed : flaky, decidedThrough: at });
  }

  function toggle() {
    if (running) { setPlayback({ ...playback, running: false }); return; }
    if (end) { load(mode, true, false, flaky); return; }
    if (!guided && step.branch) return;
    if (at === 0 || progress.current >= stepMs) {
      const next = at + 1;
      progress.current = next === steps.length - 1 ? stepMs : 0;
      setPlayback({ ...playback, at: next, running: next !== steps.length - 1 });
    } else setPlayback({ ...playback, running: true });
  }

  function tour() {
    if (guided && !end) { toggle(); return; }
    setSpeed(1);
    load(0, true, true, true);
  }

  function inspect(node: number, element: SVGGElement) {
    trigger.current = element;
    setPlayback({ ...playback, running: false });
    setSelected(node);
  }

  function dismiss() {
    const node = dialog.current;
    if (node?.open && typeof node.close === 'function') node.close();
    else node?.removeAttribute('open');
    setSelected(null);
    trigger.current?.focus();
  }

  function shortcuts(event: KeyboardEvent<HTMLDivElement>) {
    if (selected !== null || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      (event.target instanceof Element && event.target.closest('button, input, select, textarea, a, [role="button"], [contenteditable]'))) return;
    if (event.code === 'Space') { event.preventDefault(); toggle(); }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      move(at + (event.key === 'ArrowRight' ? 1 : -1));
    }
  }

  useEffect(() => {
    const node = lab.current;
    if (node && !node.contains(document.activeElement)) node.focus();
  }, []);

  const part = selected === null ? null : parts[selected];
  const history = steps.slice(0, at + 1);
  const entries = history.flatMap((snapshot, index) => {
    const label = inbox ? snapshot.mailEvent : snapshot.event;
    if (!label && (inbox || index !== 0)) return [];
    return [{ id: index, t: snapshot.t, label: label || 'Monitoring started', color: snapshot.color,
      detail: inbox ? `Pulse · #042 · ${snapshot.emails === 1 ? 'Two scheduled checks failed.' : 'Two healthy checks confirmed recovery.'}`
        : `Identity API · ${snapshot.health}` }];
  }).reverse();
  const tip = mode === 3 ? 'A coverage gap means a missing observation. It cannot prove that the target was down.'
    : mode === 4 ? 'The database tracks the run even if a job disappears from Redis.'
      : mode === 5 ? 'Email retries happen independently of scheduled checks.'
        : mode === 2 ? 'A successful HTTP response can still be too slow for the people using the service.'
          : step.emails ? 'A failed recovery stays on the same timeline, so the owner avoids repeated opening alerts.'
            : 'The first failure is a warning. A second check helps distinguish a brief error from an outage.';

  return <div ref={lab} tabIndex={-1} onKeyDown={shortcuts}
    className={`pulse-lab ${!visible || !inView || selected !== null || !running && at !== 0 ? 'paused' : ''}`}>
    <header><div>
      <svg width="35" height="35" viewBox="0 0 36 36" aria-hidden="true"><rect width="36" height="36" rx="11" fill="#35d6b1" />
        <path d="M5 19H11L15 9L21 27L25 17H31" fill="none" stroke="#082e2d" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <strong>Pulse Lab</strong><span className="lab-heading">How it works</span>
      {returnTo && <a data-pulse-link href={returnTo} className="lab-return">Back to Pulse</a>}
      <div className={returnTo ? 'badge' : 'right badge'}>Simulation</div><ThemeToggle />
    </div></header>
    <main>
      <div className="intro"><div><h1>{titles[mode]}</h1><p>Follow a check from the scheduler to your inbox. You control what happens next.</p></div>
        <button type="button" className="primary" onClick={tour}><Icon name={guided && running ? 'pause' : 'play'} />
          {guided && !end ? (running ? 'Pause tour' : 'Resume tour') : 'Watch the 35s tour'}</button>
      </div>
      <div className="toolbar" role="group" aria-label="Choose a scenario">{scenarios.map((scenario, index) =>
        <button key={scenario} type="button" aria-pressed={index === mode} onClick={() => load(index)}><b aria-hidden="true">0{index + 1}</b>{scenario}</button>)}</div>
      <div className="grid">
        <section className="panel" aria-label="Simulated architecture and playback">
          <div className={`maparea${mapOnscreen ? '' : ' lab-offscreen'}`} ref={mapArea}>
            <div className="flex maptop"><span><i style={{ color: mint }} /> System map</span><code>T + {time(step.t)}</code></div>
            <SystemMap ref={map} step={step} index={at} engineering={engineering} onInspect={inspect} />
            <div className="flex mapfoot"><span>{engineering ? 'Technical details enabled' : 'Select a component to explore'}</span>
              <button type="button" className="lab-xray" aria-pressed={engineering} onClick={() => setEngineering(value => !value)}>
                <span aria-hidden="true">⌘</span> Engineering view</button></div>
          </div>
          <div className="caption">
            <div aria-live="polite"><div className="appear" key={`${mode}-${at}`}><div className="eyebrow" style={{ color: step.color }}>
              {guided ? 'Guided tour' : scenarios[mode]} / {String(at + 1).padStart(2, '0')}</div>
              <h3>{step.title}</h3><p className={engineering ? 'lab-technical' : undefined}>{engineering ? step.tech : step.desc}</p></div></div>
            <div className="choice">
              {at === 0 ? <button className="primary" type="button" onClick={toggle}>{actions[mode]} →</button> : end ? <>
                <button className="primary" type="button" onClick={() => load(mode, true, false, flaky)}>Replay scenario</button>
                <button type="button" onClick={() => load((mode + 1) % scenarios.length)}>Next scenario →</button>
              </> : step.branch && !guided ? <>
                <button className="primary" type="button" onClick={() => choose(false)}>{step.branch === 'slow' ? 'Restore speed' : 'Restore service'} →</button>
                {step.branch === 'choose' && <button type="button" onClick={() => choose(true)}>Try failed recovery</button>}
              </> : <button className="primary" type="button" onClick={toggle}>{running ? 'Pause' : 'Continue →'}</button>}
            </div>
          </div>
          <div className="transport" role="group" aria-label="Playback controls">
            <button type="button" title="Restart" aria-label="Restart" onClick={() => load(mode)}><Icon name="reset" /></button>
            <button type="button" title="Previous step" aria-label="Previous step" disabled={at === 0} onClick={() => move(at - 1)}><Icon name="prev" /></button>
            <button type="button" className="primary" title={running ? 'Pause' : 'Play'} aria-label={running ? 'Pause' : 'Play'}
              disabled={Boolean(step.branch) && !guided && !running} onClick={toggle}><Icon name={running ? 'pause' : 'play'} /></button>
            <button type="button" title="Next step" aria-label="Next step" disabled={end || at === unanswered} onClick={() => move(at + 1)}><Icon name="next" /></button>
            <input aria-label="Scrub simulation" type="range" min={0} max={steps.length - 1} value={at}
              onChange={event => move(Number(event.target.value))} />
            <code>{at + 1} / {steps.length}</code>
            <select aria-label="Playback speed" value={speed} onChange={event => { lastFrame.current = null; setSpeed(Number(event.target.value)); }}>
              <option value={.5}>0.5×</option><option value={1}>1×</option><option value={2}>2×</option>
            </select>
          </div>
        </section>
        <section className="panel side" aria-label="Simulated owner dashboard">
          <div className="tele" ref={telemetry}>
            <div className="stat"><h2>Identity API</h2><span className="state" style={{ color: step.health === 'Healthy' ? mint : step.health === 'Down' ? red : amber }}><i />{step.health}</span></div>
            <small>Critical &nbsp;·&nbsp; 5 s interval &nbsp;·&nbsp; 500 ms threshold</small>
            <Heartbeat ref={heartbeat} health={step.health} />
            <div className="stat"><small>Last observation</small><code>{step.obs}</code></div>
            <div className="values"><div><small>Incident</small><b>{step.incident}</b></div>
              <div><small>Alert emails</small><b>{['None', '1 message', '2 messages'][step.emails]}</b></div></div>
          </div>
          <div className="tabs" role="group" aria-label="Timeline and inbox">
            <button type="button" aria-pressed={!inbox} onClick={() => setInbox(false)}>Event timeline</button>
            <button type="button" aria-pressed={inbox} onClick={() => setInbox(true)}>Inbox ({step.emails})</button>
          </div>
          <div className="lab-feed" ref={feed} role="region" aria-label={inbox ? 'Simulated messages' : 'Simulated events'} tabIndex={0}>
            {entries.length ? entries.map((entry, index) => <div className={`entry ${index === 0 ? 'appear' : ''}`} key={`${mode}-${entry.id}`}>
              <i style={{ color: entry.color }} /><div><b>{entry.label}</b><p>{entry.detail}</p></div><time>{time(entry.t)}</time>
            </div>) : <p className="lab-empty">No messages. Only confirmed openings and resolutions trigger an alert in this simulation.</p>}
          </div>
          <div className="tip"><b>{engineering ? 'Under the hood' : 'Why it matters'}</b><p>{engineering ? step.desc : tip}</p></div>
        </section>
      </div>
      <div className="foot"><span>Interactive preview · Illustrative timing · No external requests or real email</span>
        <span>Space to play or pause &nbsp; / &nbsp; ← → to step</span></div>
    </main>
    <dialog ref={dialog} aria-labelledby="lab-part" onCancel={event => { event.preventDefault(); dismiss(); }}>
      {part && <><div className="eyebrow">{part[2]}</div><h3 id="lab-part">{part[0]}</h3><p>{part[3]}</p><div className="flex">
        {part[4] >= 0 && <button type="button" className="primary" onClick={() => { dismiss(); load(part[4], true); }}>{actions[part[4]]}</button>}
        <button type="button" onClick={dismiss}>Back to map</button>
      </div></>}
    </dialog>
  </div>;
}
