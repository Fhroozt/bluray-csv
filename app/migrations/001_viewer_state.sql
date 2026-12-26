-- Per-viewer app state document (single-writer-per-viewer, synced whole).
-- owner_sub is the verified viewer's opaque id (apps-identity: never parsed
-- or displayed). Preview deployments are namespaced by the route handler
-- ("preview:" prefix) so preview traffic never writes production rows.
create table if not exists viewer_state (
  owner_sub text primary key,
  state_json jsonb not null,
  schema_version int not null default 1,
  updated_at timestamptz not null default now()
);
