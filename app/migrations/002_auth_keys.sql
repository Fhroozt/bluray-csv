-- Server-generated signing key for first-party session cookies.
-- Generated at runtime and persisted here (never shipped in files,
-- never supplied by the user); SESSION_SECRET env overrides it when set.
create table if not exists instance_keys (
  name text primary key,
  key_material text not null,
  created_at timestamptz not null default now()
);
