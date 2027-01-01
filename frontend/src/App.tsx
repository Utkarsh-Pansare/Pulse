import { lazy, Suspense, useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { ThemeToggle } from './components/ThemeToggle';
import { DemoBar, DemoSettings } from './demo/DemoBar';
import { demoStore } from './demo/store';
import { useEvents } from './hooks/useEvents';
import { AuthPage } from './pages/AuthPage';
import { ApiError, endSession, errorMessage, LiveUpdates, read } from './services/api';
import type { Data, User } from './services/types';

const OverviewPage = lazy(() => import('./pages/OverviewPage').then(({ OverviewPage }) => ({ default: OverviewPage })));
const MonitorsPage = lazy(() => import('./pages/MonitorsPage').then(({ MonitorsPage }) => ({ default: MonitorsPage })));
const MonitorDetailsPage = lazy(() => import('./pages/MonitorDetailsPage').then(({ MonitorDetailsPage }) => ({ default: MonitorDetailsPage })));
const IncidentsPage = lazy(() => import('./pages/IncidentsPage').then(({ IncidentsPage }) => ({ default: IncidentsPage })));
const NotificationsPage = lazy(() => import('./pages/NotificationsPage').then(({ NotificationsPage }) => ({ default: NotificationsPage })));
const SettingsPage = import.meta.env.MODE === 'demo' ? null
  : lazy(() => import('./pages/SettingsPage').then(({ SettingsPage }) => ({ default: SettingsPage })));
const PulseLabPage = lazy(() => import('./pages/PulseLabPage').then(({ PulseLabPage }) => ({ default: PulseLabPage })));

const isDemo = import.meta.env.MODE === 'demo';
const monitorPath = /^\/monitors\/([^/]+)\/?$/;
const incidentPath = /^\/incidents\/([^/]+)\/?$/;
const primaryRoutes = { '/': 'Overview', '/monitors': 'Monitors', '/incidents': 'Incidents',
  '/notifications': 'Notifications', '/settings': 'Settings' };
const currentLocation = () => window.location.pathname + window.location.search;
type Session =
  | { status: 'loading' | 'signed-out' | 'signing-out' }
  | { status: 'signed-in'; user: User }
  | { status: 'error' | 'logout-error'; message: string };

function initials(name: string) {
  return name.trim().split(/\s+/u).slice(0, 2).map((part) => Array.from(part)[0]).join('').toUpperCase();
}

export function App() {
  const [route, setRoute] = useState(currentLocation);
  const knownSession = useRef(false);
  const rememberSession = useCallback((signedIn: boolean) => { knownSession.current = signedIn; }, []);
  const navigate = useCallback((next: string, replace = false) => {
    if (currentLocation() !== next) {
      if (replace) window.history.replaceState(null, '', next);
      else window.history.pushState(null, '', next);
    }
    setRoute(next);
  }, []);

  useEffect(() => {
    const onPopState = () => setRoute(currentLocation());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  function followLink(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!(event.target instanceof Element)) return;
    const anchor = event.target.closest<HTMLAnchorElement>('a[data-pulse-link]');
    if (!anchor || anchor.origin !== window.location.origin) return;
    event.preventDefault();
    navigate(anchor.pathname + anchor.search);
  }

  return <div onClick={followLink}>
    {/^\/how-it-works\/?(?:\?|$)/.test(route)
      ? <Suspense fallback={<main className="session-panel" role="status">Loading Pulse Lab…</main>}>
        <PulseLabPage returnTo={isDemo || knownSession.current ? '/' : '/login'} />
      </Suspense>
      : <ProtectedApp route={route} navigate={navigate} rememberSession={rememberSession} />}
  </div>;
}

function ProtectedApp({ route, navigate, rememberSession }: {
  route: string; navigate: (next: string, replace?: boolean) => void; rememberSession: (signedIn: boolean) => void;
}) {
  const [session, setSession] = useState<Session>({ status: 'loading' });
  const [notice, setNotice] = useState('');
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const logoutRequest = useRef<AbortController | null>(null);
  const [path, search = ''] = route.split('?', 2);
  const monitorId = monitorPath.exec(path)?.[1];
  const incidentId = incidentPath.exec(path)?.[1];
  const section = monitorId ? '/monitors' : incidentId ? '/incidents' : path;

  useEffect(() => () => logoutRequest.current?.abort(), []);

  useEffect(() => {
    if (isDemo) return;
    const controller = new AbortController();
    read<Data<User>>('/auth/me', controller.signal).then(({ data }) => {
      if (!controller.signal.aborted) setSession({ status: 'signed-in', user: data });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) setSession({ status: 'signed-out' });
      else setSession({ status: 'error', message: errorMessage(error) });
    });
    return () => controller.abort();
  }, [sessionAttempt]);

  useEffect(() => {
    if (isDemo) {
      if (!Object.hasOwn(primaryRoutes, section)) navigate('/', true);
      return;
    }
    if (session.status === 'signed-in' || session.status === 'signed-out') rememberSession(session.status === 'signed-in');
    if (session.status === 'signed-in' && !Object.hasOwn(primaryRoutes, section)) navigate('/', true);
    if (session.status === 'signed-out' && path !== '/login' && path !== '/register') navigate('/login', true);
  }, [navigate, path, rememberSession, section, session.status]);

  const expire = useCallback(() => {
    setSession({ status: 'signed-out' });
    setNotice('Your session ended. Sign in again to continue.');
    navigate('/login', true);
  }, [navigate]);

  function passwordChanged() {
    setSession({ status: 'signed-out' });
    setNotice('Password changed. Sign in with your new password.');
    navigate('/login', true);
  }

  function signedIn(user: User) {
    setNotice('');
    setSession({ status: 'signed-in', user });
    navigate('/', true);
  }

  async function logout() {
    if (logoutRequest.current) return;
    const controller = new AbortController();
    logoutRequest.current = controller;
    setSession({ status: 'signing-out' });
    try {
      await endSession(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!(error instanceof ApiError && error.status === 401)) {
        setSession({ status: 'logout-error', message: `Sign out could not be confirmed. ${errorMessage(error)}` });
        return;
      }
    } finally {
      logoutRequest.current = null;
    }
    if (controller.signal.aborted) return;
    setNotice('');
    setSession({ status: 'signed-out' });
    navigate('/login', true);
  }

  const user = session.status === 'signed-in' ? session.user : null;
  const live = useEvents(user?.id, expire);
  const mode = path === '/register' ? 'register' : 'login';
  const dashboard = isDemo || Boolean(user);

  function resetDemo() {
    demoStore().reset();
    navigate('/', true);
    setRefresh((value) => value + 1);
  }

  return (
    <>
      <header className="site-header">
        <div className="header-inner">
          <div className="brand">
            <svg viewBox="0 0 36 36" width="36" height="36" aria-hidden="true">
              <rect width="36" height="36" rx="10" fill="#087a70" />
              <path d="M5 19H11L15 9L21 27L25 17H31" fill="none" stroke="white" strokeWidth="2.4"
                strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>Pulse</span>
          </div>
          {dashboard && (
            <nav className="main-nav" aria-label="Main navigation">
              {Object.entries(primaryRoutes).map(([href, label]) => <a key={href} data-pulse-link href={href}
                aria-current={section === href ? 'page' : undefined}>{label}</a>)}
              <a data-pulse-link href="/how-it-works">How it works</a>
            </nav>
          )}
          <div className="header-actions">
            {!dashboard && session.status !== 'signed-out' && <a data-pulse-link href="/how-it-works">How it works</a>}
            <ThemeToggle />
            {!isDemo && user && <>
              <button className="control compact" type="button" onClick={() => setRefresh((value) => value + 1)}>
                Refresh
              </button>
              <button className="control compact" type="button" onClick={logout}>Sign out</button>
              <div className="account" aria-label={`Signed in as ${user.name}, ${user.email}`}>
                <span className="account-name">{user.name}</span>
                <span className="avatar" aria-hidden="true">{initials(user.name)}</span>
                <span className="sr-only">{user.email}</span>
              </div>
            </>}
          </div>
        </div>
      </header>
      {isDemo && <DemoBar onReset={resetDemo} />}
      {!isDemo && user && (live.status === 'reconnecting' || live.status === 'closed') && <div className="live-status">
        <span role="status">{live.status === 'closed' ? 'Live updates disconnected.' : 'Reconnecting live updates…'}</span>
        {live.status === 'closed' && <button type="button" className="control compact" onClick={live.reconnect}>Reconnect</button>}
      </div>}
      {dashboard && <LiveUpdates.Provider value={live.subscribe}><Suspense key={user?.id ?? user?.email ?? 'demo'} fallback={<main className="session-panel" role="status">Loading Pulse…</main>}>
        {monitorId ? <MonitorDetailsPage key={monitorId} id={monitorId} refresh={refresh} onExpired={expire} />
          : section === '/monitors' ? <MonitorsPage refresh={refresh} onExpired={expire}
            onCreated={(id) => navigate(`/monitors/${encodeURIComponent(id)}`)} />
          : section === '/incidents' ? <IncidentsPage key={incidentId ?? 'list'} id={incidentId} search={search}
            refresh={refresh} onExpired={expire} onFilter={(query) => navigate(`/incidents${query}`, true)} />
          : section === '/notifications' ? <NotificationsPage search={search} refresh={refresh} onExpired={expire}
            onFilter={(query) => navigate(`/notifications${query}`, true)} />
          : section === '/settings' ? isDemo ? <DemoSettings onReset={resetDemo} /> : user && SettingsPage && <SettingsPage user={user} onUpdated={(updated) => {
            setSession((current) => current.status === 'signed-in' && current.user.id === user.id
              ? { status: 'signed-in', user: updated } : current);
          }} onExpired={expire} onPasswordChanged={passwordChanged} />
          : <OverviewPage refresh={refresh} onExpired={expire} />}
      </Suspense></LiveUpdates.Provider>}
      {!isDemo && session.status === 'signed-out' && (
        <AuthPage key={mode} mode={mode} notice={notice} onSignedIn={signedIn} onRegistered={() => {
          setNotice('Account created. Sign in to continue.');
          navigate('/login', true);
        }} onNavigate={(next) => {
          setNotice('');
          navigate(`/${next}`);
        }} />
      )}
      {!isDemo && session.status === 'loading' && <main className="session-panel" role="status">Checking your session…</main>}
      {!isDemo && session.status === 'signing-out' && <main className="session-panel" role="status">Signing out…</main>}
      {!isDemo && session.status === 'error' && (
        <main className="session-panel">
          <p role="alert">{session.message}</p>
          <button className="control" type="button" onClick={() => {
            setSession({ status: 'loading' });
            setSessionAttempt((attempt) => attempt + 1);
          }}>Retry</button>
        </main>
      )}
      {!isDemo && session.status === 'logout-error' && (
        <main className="session-panel">
          <p role="alert">{session.message}</p>
          <button className="control" type="button" onClick={logout}>Retry sign out</button>
        </main>
      )}
    </>
  );
}
