CREATE TABLE monitor_runs (
  monitor_id uuid PRIMARY KEY REFERENCES monitors(id),
  run_id uuid NOT NULL UNIQUE,
  revision integer NOT NULL CHECK (revision > 0),
  kind text NOT NULL CHECK (kind IN ('SCHEDULED', 'MANUAL')),
  scheduled_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'PENDING',
  dispatch_attempt integer NOT NULL DEFAULT 0 CHECK (dispatch_attempt >= 0),
  dispatch_after timestamptz NOT NULL DEFAULT now(),
  execution_token uuid,
  started_at timestamptz,
  lease_until timestamptz,
  CHECK (
    (state = 'PENDING' AND execution_token IS NULL AND started_at IS NULL AND lease_until IS NULL)
    OR
    (state = 'RUNNING' AND execution_token IS NOT NULL AND started_at IS NOT NULL
      AND lease_until IS NOT NULL AND lease_until > started_at)
  )
);

CREATE TABLE check_results (
  run_id uuid PRIMARY KEY,
  monitor_id uuid NOT NULL REFERENCES monitors(id),
  revision integer NOT NULL CHECK (revision > 0),
  kind text NOT NULL CHECK (kind IN ('SCHEDULED', 'MANUAL')),
  scheduled_at timestamptz NOT NULL,
  started_at timestamptz CHECK (started_at IS NULL OR started_at <= finished_at),
  finished_at timestamptz NOT NULL,
  duration_ms integer CHECK (duration_ms >= 0),
  outcome text NOT NULL,
  http_status smallint CHECK (http_status BETWEEN 100 AND 599),
  error_kind text,
  CHECK (
    (outcome = 'GAP' AND duration_ms IS NULL AND http_status IS NULL AND error_kind IS NOT NULL
      AND error_kind IN ('MISSED', 'WORKER_LOST', 'INTERRUPTED'))
    OR
    (started_at IS NOT NULL AND duration_ms IS NOT NULL AND (
      (outcome IN ('HEALTHY', 'DEGRADED') AND http_status IS NOT NULL
        AND http_status BETWEEN 200 AND 299 AND error_kind IS NULL)
      OR
      (outcome = 'FAILED' AND error_kind IS NOT NULL AND (
        (error_kind = 'HTTP_STATUS' AND http_status IS NOT NULL AND http_status NOT BETWEEN 200 AND 299)
        OR (error_kind IN ('TIMEOUT', 'DNS', 'CONNECTION') AND http_status IS NULL)
      ))
    ))
  )
);

CREATE INDEX monitor_runs_pending_dispatch_idx ON monitor_runs (dispatch_after) WHERE state = 'PENDING';
CREATE INDEX monitor_runs_running_lease_idx ON monitor_runs (lease_until) WHERE state = 'RUNNING';
CREATE INDEX check_results_history_idx ON check_results (monitor_id, finished_at DESC, run_id);
