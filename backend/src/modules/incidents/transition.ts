import type { ProbeResult } from '../checks/probe.js';

export type IncidentCause = NonNullable<ProbeResult['errorKind']>;
export type OpenIncident = {
  id: string;
  first_failure_at: Date;
  recovery_started_at: Date | null;
};

export type IncidentEvent =
  | { type: 'OPENED'; cause: IncidentCause; firstFailureAt: Date }
  | { type: 'RECOVERING' | 'RECOVERY_FAILED' | 'RESOLVED'; incidentId: string };

type Transition = {
  health: 'SUSPECTED' | 'DOWN' | 'RECOVERING' | 'HEALTHY' | 'DEGRADED';
  firstFailureAt: Date | null;
  confirmFailure: boolean;
  event: IncidentEvent | null;
};

export function transitionIncident(
  monitor: { health: string; first_failure_at: Date | null },
  incident: OpenIncident | undefined,
  result: Pick<ProbeResult, 'outcome' | 'errorKind'>,
  finishedAt: Date,
): Transition {
  const { outcome } = result;
  if (incident) {
    const firstFailureAt = incident.first_failure_at;
    const incidentId = incident.id;
    const recovering = incident.recovery_started_at !== null;
    if (outcome === 'FAILED') {
      return {
        health: 'DOWN', firstFailureAt, confirmFailure: false,
        event: recovering ? { type: 'RECOVERY_FAILED', incidentId } : null,
      };
    }
    return recovering
      ? { health: outcome, firstFailureAt: null, confirmFailure: false, event: { type: 'RESOLVED', incidentId } }
      : { health: 'RECOVERING', firstFailureAt, confirmFailure: false, event: { type: 'RECOVERING', incidentId } };
  }

  if (outcome !== 'FAILED') {
    return { health: outcome, firstFailureAt: null, confirmFailure: false, event: null };
  }
  if (monitor.health === 'SUSPECTED' && monitor.first_failure_at !== null) {
    if (result.errorKind === null) throw new Error('A confirming failure requires a cause.');
    return {
      health: 'DOWN', firstFailureAt: monitor.first_failure_at, confirmFailure: false,
      event: { type: 'OPENED', cause: result.errorKind, firstFailureAt: monitor.first_failure_at },
    };
  }
  return { health: 'SUSPECTED', firstFailureAt: finishedAt, confirmFailure: true, event: null };
}
