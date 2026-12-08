-- Run once in Supabase: SQL Editor > New query.
create table if not exists public.nexera_state (
  client_id text primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
-- Row level security on with no policies: the public anon key can read nothing.
-- Only this app's server, using the service_role key, can read and write.
alter table public.nexera_state enable row level security;
