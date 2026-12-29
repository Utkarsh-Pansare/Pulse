CREATE TABLE incidents (
  id uuid PRIMARY KEY,
  monitor_id uuid NOT NULL REFERENCES monitors(id),
  first_failure_at timestamptz NOT NULL,
  confirmed_at timestamptz NOT NULL CHECK (first_failure_at <= confirmed_at),
  recovery_started_at timestamptz CHECK (recovery_started_at IS NULL OR confirmed_at <= recovery_started_at),
  resolved_at timestamptz CHECK (
    resolved_at IS NULL OR (recovery_started_at IS NOT NULL AND recovery_started_at <= resolved_at)
  ),
  cause text NOT NULL CHECK (cause IN ('HTTP_STATUS', 'TIMEOUT', 'DNS', 'CONNECTION'))
);

CREATE TABLE incident_events (
  id uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents(id),
  run_id uuid NOT NULL UNIQUE REFERENCES check_results(run_id),
  event_type text NOT NULL CHECK (event_type IN ('OPENED', 'RECOVERING', 'RECOVERY_FAILED', 'RESOLVED')),
  occurred_at timestamptz NOT NULL
);

CREATE TABLE notifications (
  id uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents(id),
  event_type text NOT NULL CHECK (event_type IN ('OPENED', 'RESOLVED')),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'SENDING', 'SENT', 'FAILED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz DEFAULT now(),
  claim_token uuid,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  UNIQUE (incident_id, event_type),
  CHECK ((state = 'PENDING') = (next_attempt_at IS NOT NULL)),
  CHECK ((state = 'SENDING') = (claim_token IS NOT NULL) AND (state = 'SENDING') = (lease_until IS NOT NULL)),
  CHECK ((state = 'SENT') = (sent_at IS NOT NULL))
);

CREATE UNIQUE INDEX incidents_open_monitor_idx ON incidents (monitor_id) WHERE resolved_at IS NULL;
CREATE INDEX incidents_monitor_history_idx ON incidents (monitor_id, confirmed_at DESC);
CREATE INDEX incident_events_timeline_idx ON incident_events (incident_id, occurred_at, id);
CREATE INDEX notifications_pending_idx ON notifications (next_attempt_at) WHERE state = 'PENDING';
CREATE INDEX notifications_sending_idx ON notifications (lease_until) WHERE state = 'SENDING';
