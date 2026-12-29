CREATE TABLE users (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (name <> '' AND name = btrim(name)),
  email text NOT NULL UNIQUE CHECK (email <> '' AND email = lower(btrim(email))),
  password_hash text NOT NULL CHECK (password_hash <> ''),
  token_version integer NOT NULL DEFAULT 0 CHECK (token_version >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
