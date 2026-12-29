CREATE TABLE monitors (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL CHECK (name <> '' AND name = btrim(name)),
  url text NOT NULL CHECK (url <> ''),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'ARCHIVED')),
  priority text NOT NULL CHECK (priority IN ('CRITICAL', 'STANDARD', 'LOW')),
  scheduling_mode text NOT NULL CHECK (scheduling_mode IN ('FIXED', 'PRIORITY', 'ADAPTIVE')),
  latency_threshold_ms integer NOT NULL CHECK (latency_threshold_ms BETWEEN 1 AND 1999),
  notifications_enabled boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  health text NOT NULL DEFAULT 'UNKNOWN'
    CHECK (health IN ('UNKNOWN', 'HEALTHY', 'DEGRADED', 'SUSPECTED', 'DOWN', 'RECOVERING')),
  healthy_streak integer NOT NULL DEFAULT 0 CHECK (healthy_streak >= 0),
  first_failure_at timestamptz CHECK (first_failure_at IS NULL OR health IN ('SUSPECTED', 'DOWN', 'RECOVERING')),
  last_check_at timestamptz,
  next_check_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT monitors_active_due CHECK ((status = 'ACTIVE') = (next_check_at IS NOT NULL))
);

CREATE INDEX monitors_owner_listing_idx ON monitors (user_id, updated_at DESC, id);
CREATE INDEX monitors_active_due_idx ON monitors (next_check_at, id) WHERE status = 'ACTIVE';
