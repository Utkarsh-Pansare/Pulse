import { describe, expect, it } from 'vitest';
import type { ProbeResult } from '../../src/modules/checks/probe.js';
import { transitionIncident, type OpenIncident } from '../../src/modules/incidents/transition.js';

const first = new Date('2026-01-01T00:00:00Z');
const finished = new Date('2026-01-01T00:00:06Z');
const open = { id: 'fixture', first_failure_at: first, recovery_started_at: null };
const recovering = { ...open, recovery_started_at: new Date('2026-01-01T00:00:04Z') };
const opened = { type: 'OPENED', cause: 'TIMEOUT', firstFailureAt: first };
const withEvent = (type: string) => ({ type, incidentId: open.id });

type Case = {
  health: string;
  incident?: OpenIncident;
  outcome: ProbeResult['outcome'];
  nextHealth: string;
  firstFailureAt: Date | null;
  event?: object;
  confirmation?: boolean;
};

describe('scheduled incident transitions', () => {
  it.each<Case>([
    { health: 'UNKNOWN', outcome: 'FAILED', nextHealth: 'SUSPECTED', firstFailureAt: finished, confirmation: true },
    { health: 'HEALTHY', outcome: 'FAILED', nextHealth: 'SUSPECTED', firstFailureAt: finished, confirmation: true },
    { health: 'SUSPECTED', outcome: 'FAILED', nextHealth: 'DOWN', firstFailureAt: first, event: opened },
    { health: 'SUSPECTED', outcome: 'HEALTHY', nextHealth: 'HEALTHY', firstFailureAt: null },
    { health: 'SUSPECTED', outcome: 'DEGRADED', nextHealth: 'DEGRADED', firstFailureAt: null },
    { health: 'DOWN', incident: open, outcome: 'FAILED', nextHealth: 'DOWN', firstFailureAt: first },
    { health: 'DOWN', incident: open, outcome: 'HEALTHY', nextHealth: 'RECOVERING', firstFailureAt: first, event: withEvent('RECOVERING') },
    { health: 'DOWN', incident: open, outcome: 'DEGRADED', nextHealth: 'RECOVERING', firstFailureAt: first, event: withEvent('RECOVERING') },
    { health: 'RECOVERING', incident: recovering, outcome: 'FAILED', nextHealth: 'DOWN', firstFailureAt: first, event: withEvent('RECOVERY_FAILED') },
    { health: 'RECOVERING', incident: recovering, outcome: 'HEALTHY', nextHealth: 'HEALTHY', firstFailureAt: null, event: withEvent('RESOLVED') },
    { health: 'RECOVERING', incident: recovering, outcome: 'DEGRADED', nextHealth: 'DEGRADED', firstFailureAt: null, event: withEvent('RESOLVED') },
    { health: 'UNKNOWN', outcome: 'HEALTHY', nextHealth: 'HEALTHY', firstFailureAt: null },
    { health: 'HEALTHY', outcome: 'DEGRADED', nextHealth: 'DEGRADED', firstFailureAt: null },
  ])('maps $health and $outcome to $nextHealth', ({ health, incident, outcome, nextHealth, firstFailureAt, event, confirmation }) => {
    expect(transitionIncident(
      { health, first_failure_at: health === 'SUSPECTED' ? first : null },
      incident, { outcome, errorKind: outcome === 'FAILED' ? 'TIMEOUT' : null }, finished,
    )).toEqual({ health: nextHealth, firstFailureAt, confirmFailure: confirmation ?? false, event: event ?? null });
  });
});
