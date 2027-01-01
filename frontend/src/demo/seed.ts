import type { Check, Incident, IncidentDetail, MonitorDetail, Notification } from '../services/types';

export const minute = 60_000;
export const iso = (time: number) => new Date(time).toISOString();
export const demoId = (number: number) => `${number.toString(16).padStart(8, '0')}-0000-4000-8000-000000000001`;
export const identityId = demoId(1);
export const demoTargets = ['https://catalog.example/health', 'https://orders.example/health',
  'https://status.example/health'] as const;
export const intervals = { CRITICAL: 5, STANDARD: 30, LOW: 60 };

const names = ['Identity API', 'Search API', 'Billing API', 'File Storage', 'Reports API', 'Auth Gateway',
  'Cache Service', 'Analytics API', 'Image Service', 'Webhook Delivery'];

// Ages align with generated observations so the incident timeline agrees with check history.
const outages = [
  { index: 1, fail: 170, confirm: 165, recover: 160, resolve: 155 },
  { index: 3, fail: 2880, confirm: 2875, recover: 2870, resolve: 2865 },
  { index: 9, fail: 18, confirm: 17, recover: null, resolve: null },
] as const;

const observedAt = (seed: number, age: number) => seed - age * minute - 1000;

export function incidentEvent(incident: Incident, eventType: IncidentDetail['events'][number]['eventType'], occurredAt: string) {
  return { id: incident.id.slice(0, -1) + ({ OPENED: '2', RECOVERING: '3', RECOVERY_FAILED: '4', RESOLVED: '5' })[eventType],
    eventType, occurredAt };
}

export function email(incident: Incident, eventType: Notification['eventType'], at: string): Notification {
  return { id: incident.id.slice(0, -1) + (eventType === 'OPENED' ? '6' : '7'), incidentId: incident.id, eventType,
    state: 'SENT', attempts: 1, createdAt: at, nextAttemptAt: null, sentAt: at };
}

export function initialRecords(seed: number) {
  const monitors = names.map((name, index): MonitorDetail => {
    const priority = index === 0 || index === 9 ? 'CRITICAL' : index === 2 || index === 5 ? 'STANDARD' : 'LOW';
    return { id: demoId(index + 1), name, priority, status: 'ACTIVE',
      health: index === 9 ? 'DOWN' : index === 7 || index === 8 ? 'DEGRADED' : 'HEALTHY',
      isStale: false, lastCheckAt: iso(observedAt(seed, 0)), nextCheckAt: iso(seed + intervals[priority] * 1000),
      url: `https://${name.toLowerCase().replaceAll(' ', '-')}.example/health`,
      latencyThresholdMs: 500, schedulingMode: 'ADAPTIVE', notificationsEnabled: true };
  });
  const incidents = outages.map(({ index, fail, confirm, recover, resolve }, n): IncidentDetail => {
    const incident: Incident = { id: demoId(100 + n), monitorId: monitors[index].id,
      state: resolve === null ? 'OPEN' : 'RESOLVED', cause: 'HTTP_STATUS',
      firstFailureAt: iso(observedAt(seed, fail)), confirmedAt: iso(observedAt(seed, confirm)),
      recoveryStartedAt: recover === null ? null : iso(observedAt(seed, recover)),
      resolvedAt: resolve === null ? null : iso(observedAt(seed, resolve)) };
    const events = [incidentEvent(incident, 'OPENED', incident.confirmedAt)];
    if (incident.recoveryStartedAt) events.push(incidentEvent(incident, 'RECOVERING', incident.recoveryStartedAt));
    if (incident.resolvedAt) events.push(incidentEvent(incident, 'RESOLVED', incident.resolvedAt));
    return { ...incident, events };
  });
  const notifications = incidents.flatMap((incident) => [
    email(incident, 'OPENED', incident.confirmedAt), ...(incident.resolvedAt ? [email(incident, 'RESOLVED', incident.resolvedAt)] : []),
  ]);
  return { monitors, incidents, notifications };
}

export function observation(monitorId: string, runId: string, time: number, outcome: Check['outcome'],
  durationMs: number | null, kind: Check['kind'] = 'SCHEDULED'): Check {
  return { monitorId, runId, kind, finishedAt: iso(time), outcome, durationMs,
    httpStatus: outcome === 'GAP' ? null : outcome === 'FAILED' ? 503 : 200,
    errorKind: outcome === 'GAP' ? 'MISSED' : outcome === 'FAILED' ? 'HTTP_STATUS' : null };
}

export function* seedHistory(seed: number, monitorId: string, from: number) {
  const index = names.findIndex((_, n) => demoId(n + 1) === monitorId);
  if (index < 0) return;
  const outage = outages.find((item) => item.index === index);
  for (let age = 0; age < 43_200 && observedAt(seed, age) >= from; age += age < 120 ? 1 : 5) {
    const noisy = Math.imul(age + 17, 16807 + index * 149) >>> 0;
    const failed = outage && age <= outage.fail && (outage.resolve === null || age > outage.recover!);
    const gap = !failed && age > 0 && (noisy % 107 === 0 || age === 20 + index)
      && age !== outage?.recover && age !== outage?.resolve;
    const slow = !failed && !gap && (index >= 7 && index <= 8 && age < 24 || age > 0 && noisy % 61 < 3)
      && age !== outage?.recover && age !== outage?.resolve;
    yield observation(monitorId, demoId(1_000_000 + index * 50_000 + age), observedAt(seed, age),
      failed ? 'FAILED' : gap ? 'GAP' : slow ? 'DEGRADED' : 'HEALTHY',
      gap ? null : failed ? 32 + noisy % 31 : slow ? 515 + noisy % 241
        : 74 + index * 11 + noisy % 107 + Math.round(14 * Math.sin(age / 13)));
  }
}
