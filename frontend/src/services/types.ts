export type User = { id: string; name: string; email: string };

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
}

export type Range = '1h' | '24h' | '7d' | '30d';
export const ranges = {
  '1h': { label: 'Last hour', bucketMinutes: 1 },
  '24h': { label: 'Last 24 hours', bucketMinutes: 15 },
  '7d': { label: 'Last 7 days', bucketMinutes: 60 },
  '30d': { label: 'Last 30 days', bucketMinutes: 360 },
} satisfies Record<Range, { label: string; bucketMinutes: number }>;

export type Health = 'UNKNOWN' | 'HEALTHY' | 'DEGRADED' | 'SUSPECTED' | 'DOWN' | 'RECOVERING';
export type Priority = 'CRITICAL' | 'STANDARD' | 'LOW';
export type MonitorStatus = 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
export type SchedulingMode = 'ADAPTIVE' | 'FIXED' | 'PRIORITY';

export type MonitorSettings = {
  name: string;
  priority: Priority;
  schedulingMode: SchedulingMode;
  latencyThresholdMs: number;
  notificationsEnabled: boolean;
};

export type Monitor = {
  id: string;
  name: string;
  status: MonitorStatus;
  health: Health;
  isStale: boolean;
  priority: Priority;
  lastCheckAt: string | null;
  nextCheckAt: string | null;
};

export type MonitorDetail = Monitor & MonitorSettings & { url: string };

export type CheckKind = 'SCHEDULED' | 'MANUAL';
export type CheckOutcome = 'HEALTHY' | 'DEGRADED' | 'FAILED' | 'GAP';
export type Check = {
  runId: string;
  monitorId: string;
  kind: CheckKind;
  finishedAt: string;
  durationMs: number | null;
  outcome: CheckOutcome;
  httpStatus: number | null;
  errorKind: string | null;
};

export type ManualReceipt = {
  runId: string;
  monitorId: string;
  kind: 'MANUAL';
  state: 'PENDING' | 'RUNNING';
};

export type Incident = {
  id: string;
  monitorId: string;
  state: 'OPEN' | 'RESOLVED';
  firstFailureAt: string;
  confirmedAt: string;
  recoveryStartedAt: string | null;
  resolvedAt: string | null;
  cause: 'HTTP_STATUS' | 'TIMEOUT' | 'DNS' | 'CONNECTION';
};

export const incidentCauses = {
  HTTP_STATUS: 'Unexpected HTTP status', TIMEOUT: 'Request timed out',
  DNS: 'DNS lookup failed', CONNECTION: 'Connection failed',
} satisfies Record<Incident['cause'], string>;

export type IncidentEvent = {
  id: string;
  eventType: 'OPENED' | 'RECOVERING' | 'RECOVERY_FAILED' | 'RESOLVED';
  occurredAt: string;
};
export type IncidentDetail = Incident & { events: IncidentEvent[] };

export type Notification = {
  id: string;
  incidentId: string;
  eventType: 'OPENED' | 'RESOLVED';
  state: 'PENDING' | 'SENDING' | 'SENT' | 'FAILED';
  attempts: number;
  createdAt: string;
  nextAttemptAt: string | null;
  sentAt: string | null;
};

export type Overview = {
  to: string;
  activeMonitorCount: number;
  openIncidentCount: number;
  metrics: {
    successRatePct: number | null;
    completedChecks: number;
    p95Ms: number | null;
    gapCount: number;
  };
};

export type MonitorAnalytics = {
  from: string;
  to: string;
  buckets: Array<{ from: string; to: string; metrics: { p50Ms: number | null; p95Ms: number | null } }>;
};

export type Data<T> = { data: T };
export type List<T> = Data<T[]> & { meta: { page: number; limit: number; hasNext: boolean } };
