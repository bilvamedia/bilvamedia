create table public.analytics_events (
  id bigint generated always as identity primary key,
  actor_id uuid references public.marketplace_users(id) on delete set null,
  name text not null,
  properties jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table public.jobs (
  id bigint generated always as identity primary key,
  type text not null check (type in ('notification','retention_delete','storage_delete')),
  payload jsonb not null,
  dedupe_key text unique,
  status text not null default 'pending' check (status in ('pending','running','done','failed')),
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  locked_at timestamptz,
  lock_token uuid,
  completed_at timestamptz,
  last_error text,
  created_at timestamptz not null default now()
);

alter table public.analytics_events enable row level security;
alter table public.jobs enable row level security;

revoke all on public.analytics_events, public.jobs from public, anon, authenticated;
revoke all on sequence public.analytics_events_id_seq, public.jobs_id_seq from public, anon, authenticated;
grant all on public.analytics_events, public.jobs to service_role;
grant all on sequence public.analytics_events_id_seq, public.jobs_id_seq to service_role;

-- Hosted PostgREST cannot query the auth schema. This service-only helper keeps
-- session verification in SQL and returns only a boolean, never Auth rows.
create function public.marketplace_session_is_unrevoked(
  p_user_id uuid,
  p_session_id uuid,
  p_sessions_revoked_at timestamptz
) returns boolean
language sql stable security definer
set search_path = pg_catalog
as $$
  select exists (
    select 1
    from auth.sessions session_row
    where session_row.id = p_session_id
      and session_row.user_id = p_user_id
      and (p_sessions_revoked_at is null or session_row.created_at > p_sessions_revoked_at)
  );
$$;

revoke all on function public.marketplace_session_is_unrevoked(uuid,uuid,timestamptz) from public, anon, authenticated;
grant execute on function public.marketplace_session_is_unrevoked(uuid,uuid,timestamptz) to service_role;

create index audit_subject_idx on public.audit_events (subject_type, subject_id, created_at desc);
create index analytics_name_idx on public.analytics_events (name, created_at desc);
create index jobs_claim_idx on public.jobs (status, available_at, id);
