-- Task 10: agreements, submissions, and two-sided completion. Client Data API
-- access is denied for every Task 10 table; only the service-mediated Edge API
-- mutates them. All payload validation runs before casts, locks that mutate
-- state, or marketplace_idempotency_begin, and failures expose codes, never raw SQL.

create type public.agreement_status as enum ('draft','signed','superseded');
revoke usage on type public.agreement_status from public, anon, authenticated;
grant usage on type public.agreement_status to service_role;

create table public.agreements (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.requests(id) on delete cascade,
  version integer not null check (version between 1 and 2147483647),
  terms jsonb not null check (jsonb_typeof(terms) = 'object'),
  status public.agreement_status not null default 'draft',
  sender_signed_at timestamptz,
  recipient_signed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (request_id, version),
  -- Composite target for submissions: an agreement can only be referenced with
  -- its own request and version, so cross-request and stale-version links fail.
  unique (id, request_id, version),
  check (status <> 'signed' or (sender_signed_at is not null and recipient_signed_at is not null)),
  check (status <> 'draft' or (sender_signed_at is null or recipient_signed_at is null)),
  check (status <> 'superseded' or (sender_signed_at is not null and recipient_signed_at is not null))
);

create table public.submissions (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.requests(id) on delete cascade,
  agreement_id uuid not null,
  agreement_version integer not null check (agreement_version between 1 and 2147483647),
  version integer not null check (version between 1 and 2147483647),
  note text not null check (note ~ '\S' and char_length(note) between 1 and 4000),
  created_by uuid not null references public.marketplace_users(id) on delete cascade,
  replaces_submission_id uuid references public.submissions(id) on delete restrict,
  replaced_at timestamptz,
  created_at timestamptz not null default now(),
  unique (agreement_id, version),
  foreign key (agreement_id, request_id, agreement_version)
    references public.agreements (id, request_id, version) on delete restrict
);
create unique index one_current_submission_per_request on public.submissions (request_id)
  where replaced_at is null;

create table public.submission_files (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null references public.submissions(id) on delete cascade,
  storage_path text not null unique check (char_length(storage_path) between 1 and 300),
  filename text not null check (
    char_length(filename) between 1 and 180
    and filename !~ '[[:cntrl:]/\\:]'
    and filename not in ('.', '..')
    and filename = public.marketplace_trim_text(filename)
  ),
  mime_type text not null check (mime_type in ('image/jpeg','image/png','image/webp','video/mp4','video/webm','application/pdf')),
  size_bytes bigint not null check (size_bytes between 1 and 104857600),
  created_at timestamptz not null default now()
);

alter table public.agreements enable row level security;
alter table public.submissions enable row level security;
alter table public.submission_files enable row level security;
revoke all on public.agreements, public.submissions, public.submission_files from public, anon, authenticated;
grant all on public.agreements, public.submissions, public.submission_files to service_role;

create index agreements_request_idx on public.agreements (request_id, version desc, id);
create index submissions_request_idx on public.submissions (request_id, version desc, id);
create index submissions_agreement_idx on public.submissions (agreement_id, version desc, id);
create index submission_files_submission_idx on public.submission_files (submission_id, storage_path, id);

-- Canonical terms form: every string leaf is trimmed exactly as the Edge layer
-- trims input, so HTTP-side and SQL-side equality agree on the same bytes.
create function public.marketplace_normalize_agreement_terms(p_value jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_key text;
  v_child jsonb;
  v_out jsonb;
begin
  if jsonb_typeof(p_value) = 'object' then
    v_out := '{}'::jsonb;
    for v_key, v_child in select key, value from jsonb_each(p_value) loop
      v_out := v_out || jsonb_build_object(v_key, public.marketplace_normalize_agreement_terms(v_child));
    end loop;
    return v_out;
  end if;
  if jsonb_typeof(p_value) = 'array' then
    return coalesce((
      select jsonb_agg(public.marketplace_normalize_agreement_terms(entry.value) order by entry.ordinality)
      from jsonb_array_elements(p_value) with ordinality as entry (value, ordinality)
    ), '[]'::jsonb);
  end if;
  if jsonb_typeof(p_value) = 'string' then
    return to_jsonb(public.marketplace_trim_text(p_value #>> '{}'));
  end if;
  return p_value;
end;
$$;

-- Independent SQL mirror of the shared Zod terms contract. p_mode is the linked
-- brief's collaboration mode; exactly that mode object may appear, matching the
-- top-level key set enforced below. Deadline casts intentionally raise through
-- the caller's handler so impossible dates become invalid_submission.
create function public.marketplace_validate_agreement_terms(p_terms jsonb, p_mode text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_keys text[];
  v_expected text[];
  v_mode_key text;
  v_value jsonb;
  v_key text;
  v_item jsonb;
  v_total integer;
  v_seen integer;
  v_bad constant text := 'invalid_submission: Agreement terms are invalid';
begin
  if p_mode not in ('skill_exchange','barter','paid')
    or p_terms is null or jsonb_typeof(p_terms) <> 'object' then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  v_mode_key := case p_mode when 'skill_exchange' then 'skillExchange' else p_mode end;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_terms) k(object_key);
  select array_agg(k order by k) into v_expected
    from unnest(array['deliverables','deadlines','revisionLimit','usageRights','attribution','cancellationTerms', v_mode_key]) k;
  if v_keys is distinct from v_expected then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  if jsonb_typeof(p_terms->'deliverables') <> 'array'
    or jsonb_typeof(p_terms->'deadlines') <> 'array'
    or jsonb_typeof(p_terms->'revisionLimit') <> 'number' then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  -- Text fields: trimmed, nonblank, code-point bounded (Postgres text has no NUL).
  foreach v_item in array array[
    p_terms->'usageRights', p_terms->'attribution', p_terms->'cancellationTerms'
  ]::jsonb[] loop
    if jsonb_typeof(v_item) <> 'string' then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
  end loop;
  if public.marketplace_trim_text(p_terms->>'usageRights') = '' or char_length(public.marketplace_trim_text(p_terms->>'usageRights')) > 1000
    or public.marketplace_trim_text(p_terms->>'attribution') = '' or char_length(public.marketplace_trim_text(p_terms->>'attribution')) > 500
    or public.marketplace_trim_text(p_terms->>'cancellationTerms') = '' or char_length(public.marketplace_trim_text(p_terms->>'cancellationTerms')) > 1000 then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  if (p_terms->>'revisionLimit')::numeric <> trunc((p_terms->>'revisionLimit')::numeric)
    or (p_terms->>'revisionLimit')::numeric not between 0 and 20 then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  -- Deliverables: 0..20 unique trimmed strings within the mode's rule.
  select count(*)::int into v_total from jsonb_array_elements(p_terms->'deliverables');
  if v_total > 20 or exists (
    select 1 from jsonb_array_elements(p_terms->'deliverables') e (value)
    where jsonb_typeof(e.value) <> 'string'
      or public.marketplace_trim_text(e.value #>> '{}') = ''
      or char_length(public.marketplace_trim_text(e.value #>> '{}')) > 1000
  ) then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  if v_total > 0 then
    select count(distinct public.marketplace_trim_text(e.value #>> '{}'))::int into v_seen
      from jsonb_array_elements(p_terms->'deliverables') e (value);
    if v_seen <> v_total then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
  end if;
  if (p_mode = 'skill_exchange') <> (v_total = 0) then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  -- Deadlines: 1..20 ISO instants that are real, future, and unique.
  select count(*)::int into v_total from jsonb_array_elements(p_terms->'deadlines');
  if v_total not between 1 and 20 or exists (
    select 1 from jsonb_array_elements(p_terms->'deadlines') e (value)
    where jsonb_typeof(e.value) <> 'string'
      or (e.value #>> '{}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,6})?)?(Z|[+-][0-9]{2}:[0-9]{2})$'
  ) then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  begin
    select count(distinct (e.value #>> '{}')::timestamptz)::int into v_seen
      from jsonb_array_elements(p_terms->'deadlines') e (value);
    if v_seen <> v_total or exists (
      select 1 from jsonb_array_elements(p_terms->'deadlines') e (value)
      where (e.value #>> '{}')::timestamptz <= now()
    ) then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
  exception when sqlstate '22007' or sqlstate '22008' then
    raise exception using errcode = 'P0001', message = v_bad;
  end;
  -- Exactly the mode's own object, with its keys validated.
  v_value := p_terms -> v_mode_key;
  if jsonb_typeof(v_value) <> 'object' then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  if v_mode_key = 'paid' then
    select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(v_value) k(object_key);
    if v_keys is distinct from array['amount','currency','milestones','paymentChannel','settlementIsExternal']
      or jsonb_typeof(v_value->'amount') <> 'number'
      or jsonb_typeof(v_value->'currency') <> 'string' or (v_value->>'currency') <> 'INR'
      or jsonb_typeof(v_value->'paymentChannel') <> 'string'
      or public.marketplace_trim_text(v_value->>'paymentChannel') = ''
      or char_length(public.marketplace_trim_text(v_value->>'paymentChannel')) > 120
      or v_value->'settlementIsExternal' <> 'true'::jsonb
      or jsonb_typeof(v_value->'milestones') <> 'array' then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
    if (v_value->>'amount')::numeric <= 0 or (v_value->>'amount')::numeric > 9999999999.99
      or (v_value->>'amount')::numeric <> round((v_value->>'amount')::numeric, 2) then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
    select count(*)::int into v_total from jsonb_array_elements(v_value->'milestones');
    if v_total not between 1 and 20 or exists (
      select 1 from jsonb_array_elements(v_value->'milestones') e (value)
      where jsonb_typeof(e.value) <> 'string'
        or public.marketplace_trim_text(e.value #>> '{}') = ''
        or char_length(public.marketplace_trim_text(e.value #>> '{}')) > 500
    ) then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
    select count(distinct public.marketplace_trim_text(e.value #>> '{}'))::int into v_seen
      from jsonb_array_elements(v_value->'milestones') e (value);
    if v_seen <> v_total then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
  elsif v_mode_key = 'barter' then
    select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(v_value) k(object_key);
    if v_keys is distinct from array['recipientDeliverable','senderDeliverable'] then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
    for v_key, v_item in select key, value from jsonb_each(v_value) loop
      if jsonb_typeof(v_item) <> 'string'
        or public.marketplace_trim_text(v_item #>> '{}') = ''
        or char_length(public.marketplace_trim_text(v_item #>> '{}')) > 1000 then
        raise exception using errcode = 'P0001', message = v_bad;
      end if;
    end loop;
  else
    select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(v_value) k(object_key);
    if v_keys is distinct from array['feedbackFormat','learningObjective','noProductionDeliverable','timeCommitment']
      or v_value->'noProductionDeliverable' <> 'true'::jsonb then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
    for v_key, v_item in select key, value from jsonb_each(v_value) where key <> 'noProductionDeliverable' loop
      if jsonb_typeof(v_item) <> 'string'
        or public.marketplace_trim_text(v_item #>> '{}') = ''
        or char_length(public.marketplace_trim_text(v_item #>> '{}')) >
          (case v_key when 'timeCommitment' then 300 else 1000 end) then
        raise exception using errcode = 'P0001', message = v_bad;
      end if;
    end loop;
  end if;
  return public.marketplace_normalize_agreement_terms(p_terms);
end;
$$;

-- Wire payload shapes. Key sets are exact; UUIDs and versions are validated
-- before any cast happens.
create function public.marketplace_validate_agreement_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_keys text[];
  v_version numeric;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Agreement payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['expectedVersion','requestId','terms']
    or jsonb_typeof(p_payload->'requestId') <> 'string'
    or jsonb_typeof(p_payload->'expectedVersion') <> 'number'
    or jsonb_typeof(p_payload->'terms') <> 'object'
    or (p_payload->>'requestId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Agreement payload is invalid';
  end if;
  v_version := (p_payload->'expectedVersion')::numeric;
  if v_version <> trunc(v_version) or v_version not between 1 and 2147483647 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Agreement payload is invalid';
  end if;
end;
$$;

create function public.marketplace_validate_submission_payload(p_payload jsonb, p_replace boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_keys text[];
  v_version numeric;
  v_files jsonb;
  v_entry jsonb;
  v_total integer;
  v_seen integer;
  v_bad constant text := 'invalid_submission: Submission payload is invalid';
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if p_replace then
    if v_keys is distinct from array['expectedVersion','files','notes','requestId','submissionId']
      or jsonb_typeof(p_payload->'submissionId') <> 'string'
      or (p_payload->>'submissionId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      or jsonb_typeof(p_payload->'expectedVersion') <> 'number' then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
    v_version := (p_payload->'expectedVersion')::numeric;
    if v_version <> trunc(v_version) or v_version not between 1 and 2147483647 then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
  elsif v_keys is distinct from array['files','notes','requestId'] then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  if jsonb_typeof(p_payload->'requestId') <> 'string'
    or (p_payload->>'requestId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or jsonb_typeof(p_payload->'notes') <> 'string' then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  if char_length(public.marketplace_trim_text(p_payload->>'notes')) not between 1 and 4000 then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  v_files := p_payload->'files';
  if jsonb_typeof(v_files) <> 'array' then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  select count(*)::int into v_total from jsonb_array_elements(v_files);
  if v_total > 20 then
    raise exception using errcode = 'P0001', message = v_bad;
  end if;
  if v_total > 0 then
    if exists (
      select 1 from jsonb_array_elements(v_files) e (value)
      where jsonb_typeof(e.value) <> 'object'
        or (select array_agg(object_key order by object_key) from jsonb_object_keys(e.value) k(object_key))
          is distinct from array['filename','mimeType','sizeBytes','storagePath']
        or jsonb_typeof(e.value->'storagePath') <> 'string'
        or jsonb_typeof(e.value->'filename') <> 'string'
        or jsonb_typeof(e.value->'mimeType') <> 'string'
        or jsonb_typeof(e.value->'sizeBytes') <> 'number'
        or char_length(e.value->>'storagePath') not between 1 and 300
        or (e.value->>'storagePath') ~ '\\'
        or (e.value->>'filename') !~ '[^[:cntrl:]/\\]'
        or (e.value->>'filename') ~ '[[:cntrl:]/\\:]'
        or (e.value->>'filename') in ('.', '..')
        or (e.value->>'filename') <> public.marketplace_trim_text(e.value->>'filename')
        or char_length(e.value->>'filename') > 180
        or (e.value->>'mimeType') not in ('image/jpeg','image/png','image/webp','video/mp4','video/webm','application/pdf')
        or (e.value->'sizeBytes')::numeric <> trunc((e.value->'sizeBytes')::numeric)
        or (e.value->'sizeBytes')::numeric not between 1 and 104857600
    ) then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
    for v_entry in select entry.value from jsonb_array_elements(v_files) entry (value) loop
      if exists (
        select 1 from unnest(string_to_array(v_entry->>'storagePath', '/')) segment
        where segment = '' or segment = '.' or segment = '..'
          or segment ~ '[[:cntrl:]]' or segment in ('.', '..') or char_length(segment) > 200
      ) then
        raise exception using errcode = 'P0001', message = v_bad;
      end if;
    end loop;
    select count(distinct e.value->>'storagePath')::int into v_seen from jsonb_array_elements(v_files) e (value);
    if v_seen <> v_total then
      raise exception using errcode = 'P0001', message = v_bad;
    end if;
  end if;
end;
$$;

create function public.marketplace_validate_completion_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_keys text[];
  v_version numeric;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Completion payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['expectedVersion','requestId']
    or jsonb_typeof(p_payload->'requestId') <> 'string'
    or jsonb_typeof(p_payload->'expectedVersion') <> 'number'
    or (p_payload->>'requestId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Completion payload is invalid';
  end if;
  v_version := (p_payload->'expectedVersion')::numeric;
  if v_version <> trunc(v_version) or v_version not between 1 and 2147483647 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Completion payload is invalid';
  end if;
end;
$$;

-- Attaches declared files to a fresh submission. The caller already holds the
-- request lock; grants and Storage rows are locked in deterministic path order.
-- Declared MIME/size must equal the grant (403 media_not_authorized); the real
-- Storage object must exist with metadata matching the grant (409 media_missing).
-- Attached grants are never reused. Returns the inserted rows as body JSON.
create function public.marketplace_attach_submission_files(
  p_submission uuid, p_request uuid, p_provider uuid, p_files jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_entry jsonb;
  v_path text;
  v_grant record;
  v_object record;
  v_file record;
  v_files jsonb := '[]'::jsonb;
begin
  for v_entry in
    select entry.value from jsonb_array_elements(p_files) entry (value)
    order by (entry.value->>'storagePath') collate "C",
             (entry.value->>'filename') collate "C",
             (entry.value->>'mimeType') collate "C"
  loop
    v_path := v_entry->>'storagePath';
    select * into v_grant from public.media_upload_grants
      where bucket = 'deliverables-private' and path = v_path for update;
    if not found then
      raise exception using errcode = 'P0001', message = 'media_missing: No upload grant exists for this path';
    end if;
    if v_grant.user_id <> p_provider or v_grant.purpose <> 'deliverable'
      or v_grant.request_id is distinct from p_request
      or v_grant.mime_type <> (v_entry->>'mimeType')
      or v_grant.size_bytes <> (v_entry->>'sizeBytes')::bigint then
      raise exception using errcode = 'P0001', message = 'media_not_authorized: This upload is not available for this submission';
    end if;
    if v_grant.attached_at is not null then
      raise exception using errcode = 'P0001', message = 'media_not_authorized: This upload is already attached';
    end if;
    select metadata->>'mimetype' as mime, metadata->>'size' as size
      into v_object from storage.objects
      where bucket_id = 'deliverables-private' and name = v_path for update;
    if not found or v_object.size is distinct from v_grant.size_bytes::text
      or lower(coalesce(v_object.mime, '')) <> v_grant.mime_type then
      raise exception using errcode = 'P0001', message = 'media_missing: The stored file does not match its upload grant';
    end if;
    update public.media_upload_grants set attached_at = now()
      where bucket = 'deliverables-private' and path = v_path;
    insert into public.submission_files (submission_id, storage_path, filename, mime_type, size_bytes)
      values (p_submission, v_path, v_entry->>'filename', v_entry->>'mimeType', v_grant.size_bytes)
      returning id, storage_path, filename, mime_type, size_bytes into v_file;
    v_files := v_files || jsonb_build_array(jsonb_build_object(
      'id', v_file.id, 'storage_path', v_file.storage_path, 'filename', v_file.filename,
      'mime_type', v_file.mime_type, 'size_bytes', v_file.size_bytes
    ));
  end loop;
  return v_files;
end;
$$;

-- Sign the current draft agreement. Either participant's signature on a fresh
-- request drafts version 1; the matching counter-signature activates the
-- request. Signing never rewrites stored terms.
create function public.marketplace_agreement_sign(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_agreement public.agreements%rowtype;
  v_cached public.agreements%rowtype;
  v_result jsonb;
  v_terms jsonb;
  v_mode text;
  v_other uuid;
  v_signed boolean;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_agreement_sign');
  perform public.marketplace_validate_agreement_payload(p_payload);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_request from public.requests where id = (p_payload->>'requestId')::uuid for update;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Request not found'; end if;
  if v_request.sender_id <> p_actor and v_request.recipient_user_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: You are not a participant in this request';
  end if;
  v_other := case when p_actor = v_request.sender_id then v_request.recipient_user_id else v_request.sender_id end;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then
    -- A replay only succeeds while the drafted outcome is still the live one.
    select * into v_cached from public.agreements where id = (v_result->'body'->'agreement'->>'id')::uuid for update;
    if not found or v_request.version <> (v_result->'body'->>'requestVersion')::integer
      or v_cached.version <> (v_result->'body'->'agreement'->>'version')::integer
      or v_cached.status::text <> (v_result->'body'->'agreement'->>'status') then
      raise exception using errcode = 'P0001', message = 'version_conflict: The agreement changed after this action was applied';
    end if;
    return v_result;
  end if;
  select b.collaboration_mode into v_mode from public.briefs b where b.id = v_request.brief_id;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: The brief is no longer available'; end if;
  v_terms := public.marketplace_validate_agreement_terms(p_payload->'terms', v_mode);
  if v_request.version <> (p_payload->'expectedVersion')::integer then
    raise exception using errcode = 'P0001', message = 'version_conflict: The request changed before this action was applied';
  end if;
  if v_request.status <> 'agreement_pending' or v_request.cancellation_requested_by is not null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Signatures are only accepted on a pending agreement';
  end if;
  select * into v_agreement from public.agreements where request_id = v_request.id order by version desc limit 1 for update;
  if not found then
    insert into public.agreements (request_id, version, terms, status, sender_signed_at, recipient_signed_at)
      values (v_request.id, 1, v_terms, 'draft',
        case when p_actor = v_request.sender_id then now() end,
        case when p_actor = v_request.recipient_user_id then now() end)
      returning * into v_agreement;
    v_signed := false;
  elsif v_agreement.status = 'draft' then
    if v_agreement.terms <> v_terms then
      raise exception using errcode = 'P0001', message = 'version_conflict: The submitted terms differ from the drafted agreement';
    end if;
    if (p_actor = v_request.sender_id and v_agreement.sender_signed_at is not null)
      or (p_actor = v_request.recipient_user_id and v_agreement.recipient_signed_at is not null) then
      raise exception using errcode = 'P0001', message = 'invalid_transition: You already signed this agreement version';
    end if;
    v_signed := (p_actor = v_request.sender_id and v_agreement.recipient_signed_at is not null)
      or (p_actor = v_request.recipient_user_id and v_agreement.sender_signed_at is not null);
    update public.agreements set
      status = case when v_signed then 'signed'::public.agreement_status else 'draft'::public.agreement_status end,
      sender_signed_at = case when p_actor = v_request.sender_id then now() else sender_signed_at end,
      recipient_signed_at = case when p_actor = v_request.recipient_user_id then now() else recipient_signed_at end
      where id = v_agreement.id returning * into v_agreement;
  else
    raise exception using errcode = 'P0001', message = 'invalid_transition: This agreement version is already signed or superseded';
  end if;
  update public.requests set status = case when v_signed then 'active' else status end,
    version = version + 1, updated_at = now() where id = v_request.id returning * into v_request;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'agreement.sign', 'agreement', v_agreement.id::text,
      jsonb_build_object('agreementVersion', v_agreement.version, 'status', v_agreement.status), p_correlation_id);
  if v_signed then
    perform public.marketplace_collaboration_notify(v_other, 'agreement_signed', 'Agreement signed',
      'Both parties signed the agreement. The collaboration is active.', v_request.id,
      'agreement_signed:' || v_request.id::text || ':' || v_agreement.version::text);
  else
    perform public.marketplace_collaboration_notify(v_other, 'agreement_pending_signature', 'Signature requested',
      'Your collaborator signed the draft agreement. Review and sign it.', v_request.id,
      'agreement_pending_signature:' || v_request.id::text || ':' || v_agreement.version::text);
  end if;
  v_result := jsonb_build_object('status', 200, 'body',
    jsonb_build_object('ok', true, 'agreement', to_jsonb(v_agreement), 'requestVersion', v_request.version));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Agreement fields are invalid';
end;
$$;

-- Amend the signed agreement: the current version is superseded, an unsigned
-- draft at the next version exists, and the request returns to agreement_pending
-- until both participants sign the changed terms.
create function public.marketplace_agreement_amend(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_current public.agreements%rowtype;
  v_cached public.agreements%rowtype;
  v_new public.agreements%rowtype;
  v_result jsonb;
  v_terms jsonb;
  v_mode text;
  v_other uuid;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_agreement_amend');
  perform public.marketplace_validate_agreement_payload(p_payload);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_request from public.requests where id = (p_payload->>'requestId')::uuid for update;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Request not found'; end if;
  if v_request.sender_id <> p_actor and v_request.recipient_user_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: You are not a participant in this request';
  end if;
  v_other := case when p_actor = v_request.sender_id then v_request.recipient_user_id else v_request.sender_id end;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then
    select * into v_cached from public.agreements where id = (v_result->'body'->'agreement'->>'id')::uuid for update;
    if not found or v_request.version <> (v_result->'body'->>'requestVersion')::integer
      or v_cached.version <> (v_result->'body'->'agreement'->>'version')::integer
      or v_cached.status::text <> (v_result->'body'->'agreement'->>'status') then
      raise exception using errcode = 'P0001', message = 'version_conflict: The agreement changed after this action was applied';
    end if;
    return v_result;
  end if;
  select b.collaboration_mode into v_mode from public.briefs b where b.id = v_request.brief_id;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: The brief is no longer available'; end if;
  v_terms := public.marketplace_validate_agreement_terms(p_payload->'terms', v_mode);
  if v_request.version <> (p_payload->'expectedVersion')::integer then
    raise exception using errcode = 'P0001', message = 'version_conflict: The request changed before this action was applied';
  end if;
  if v_request.status <> 'active' or v_request.cancellation_requested_by is not null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Only active collaborations without pending cancellation can be amended';
  end if;
  select * into v_current from public.agreements where request_id = v_request.id order by version desc limit 1 for update;
  if not found or v_current.status <> 'signed' then
    raise exception using errcode = 'P0001', message = 'active_agreement_required: A signed agreement must exist before amending';
  end if;
  if v_current.terms = v_terms then
    raise exception using errcode = 'P0001', message = 'version_conflict: An amendment must change the agreed terms';
  end if;
  update public.agreements set status = 'superseded' where id = v_current.id;
  insert into public.agreements (request_id, version, terms, status)
    values (v_request.id, v_current.version + 1, v_terms, 'draft')
    returning * into v_new;
  update public.requests set status = 'agreement_pending', completion_confirmed_by = null,
    version = version + 1, updated_at = now() where id = v_request.id returning * into v_request;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'agreement.amend', 'agreement', v_new.id::text,
      jsonb_build_object('agreementVersion', v_new.version, 'status', v_new.status), p_correlation_id);
  perform public.marketplace_collaboration_notify(v_other, 'agreement_amended', 'Agreement amended',
    'Your collaborator proposed amended terms. Review and sign the new agreement.', v_request.id,
    'agreement_amended:' || v_request.id::text || ':' || v_new.version::text);
  v_result := jsonb_build_object('status', 200, 'body',
    jsonb_build_object('ok', true, 'agreement', to_jsonb(v_new), 'requestVersion', v_request.version));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Agreement fields are invalid';
end;
$$;

-- The provider records the delivery. The request advances to submitted and the
-- attached files are verified against real Storage metadata in deterministic
-- path order. Only the provider submits; the owner reviews.
create function public.marketplace_submission_create(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_submission public.submissions%rowtype;
  v_cached public.submissions%rowtype;
  v_agreement public.agreements%rowtype;
  v_result jsonb;
  v_files jsonb;
  v_mode text;
  v_next integer;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_submission_create');
  perform public.marketplace_validate_submission_payload(p_payload, false);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_request from public.requests where id = (p_payload->>'requestId')::uuid for update;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Request not found'; end if;
  if v_request.recipient_user_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: Only the provider can submit deliverables';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then
    select * into v_cached from public.submissions where id = (v_result->'body'->'submission'->>'id')::uuid for update;
    if not found or v_cached.created_by <> p_actor or v_cached.replaced_at is not null
      or v_request.version <> (v_result->'body'->>'requestVersion')::integer then
      raise exception using errcode = 'P0001', message = 'version_conflict: The submission changed after this action was applied';
    end if;
    return v_result;
  end if;
  if v_request.status = 'submitted' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Delivered work must be replaced, not created again';
  end if;
  if v_request.status <> 'active' then
    raise exception using errcode = 'P0001', message = 'active_agreement_required: A signed active agreement is required';
  end if;
  if v_request.cancellation_requested_by is not null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Resolve the pending cancellation before delivering work';
  end if;
  select b.collaboration_mode into v_mode from public.briefs b where b.id = v_request.brief_id;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: The brief is no longer available'; end if;
  select * into v_agreement from public.agreements where request_id = v_request.id order by version desc limit 1 for update;
  if not found or v_agreement.status <> 'signed' then
    raise exception using errcode = 'P0001', message = 'active_agreement_required: A signed active agreement is required';
  end if;
  v_files := p_payload->'files';
  if (v_mode = 'skill_exchange') <> (jsonb_array_length(v_files) = 0) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Deliverable files do not match the agreement mode';
  end if;
  select coalesce(max(s.version), 0) + 1 into v_next from public.submissions s where s.agreement_id = v_agreement.id;
  insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by)
    values (v_request.id, v_agreement.id, v_agreement.version, v_next,
      public.marketplace_trim_text(p_payload->>'notes'), p_actor)
    returning * into v_submission;
  v_files := public.marketplace_attach_submission_files(v_submission.id, v_request.id, p_actor, v_files);
  update public.requests set status = 'submitted', completion_confirmed_by = null,
    version = version + 1, updated_at = now() where id = v_request.id returning * into v_request;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'submission.create', 'submission', v_submission.id::text,
      jsonb_build_object('submissionVersion', v_submission.version, 'status', v_request.status), p_correlation_id);
  perform public.marketplace_collaboration_notify(v_request.sender_id, 'submission_received', 'Submission received',
    'Your collaborator submitted the delivery for review.', v_request.id,
    'submission_received:' || v_request.id::text || ':' || v_submission.id::text);
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true,
    'submission', to_jsonb(v_submission) || jsonb_build_object('files', v_files), 'requestVersion', v_request.version));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Submission fields are invalid';
end;
$$;

-- Replace the current submission while the request is submitted. The previous
-- submission is marked replaced (never deleted), the request stays submitted,
-- and any pending completion confirmation is cleared.
create function public.marketplace_submission_replace(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_target public.submissions%rowtype;
  v_submission public.submissions%rowtype;
  v_cached public.submissions%rowtype;
  v_agreement public.agreements%rowtype;
  v_result jsonb;
  v_files jsonb;
  v_mode text;
  v_limit integer;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_submission_replace');
  perform public.marketplace_validate_submission_payload(p_payload, true);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_request from public.requests where id = (p_payload->>'requestId')::uuid for update;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Request not found'; end if;
  if v_request.recipient_user_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: Only the provider can replace submissions';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then
    select * into v_cached from public.submissions where id = (v_result->'body'->'submission'->>'id')::uuid for update;
    if not found or v_cached.created_by <> p_actor or v_cached.replaced_at is not null
      or v_request.version <> (v_result->'body'->>'requestVersion')::integer then
      raise exception using errcode = 'P0001', message = 'version_conflict: The submission changed after this action was applied';
    end if;
    return v_result;
  end if;
  if v_request.version <> (p_payload->'expectedVersion')::integer then
    raise exception using errcode = 'P0001', message = 'version_conflict: The request changed before this action was applied';
  end if;
  if v_request.status <> 'submitted' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Only submitted work can be replaced';
  end if;
  if v_request.cancellation_requested_by is not null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Resolve the pending cancellation before replacing work';
  end if;
  select * into v_target from public.submissions
    where id = (p_payload->>'submissionId')::uuid and request_id = v_request.id for update;
  if not found or v_target.replaced_at is not null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Only the current submission can be replaced';
  end if;
  select * into v_agreement from public.agreements where id = v_target.agreement_id for update;
  if not found or v_agreement.status <> 'signed'
    or v_target.agreement_version <> v_agreement.version then
    raise exception using errcode = 'P0001', message = 'invalid_transition: The submission no longer matches the current agreement';
  end if;
  v_limit := (v_agreement.terms->>'revisionLimit')::integer;
  if v_target.version > v_limit then
    raise exception using errcode = 'P0001', message = 'revision_limit: The agreed revision limit allows no further replacements';
  end if;
  select b.collaboration_mode into v_mode from public.briefs b where b.id = v_request.brief_id;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: The brief is no longer available'; end if;
  v_files := p_payload->'files';
  if (v_mode = 'skill_exchange') <> (jsonb_array_length(v_files) = 0) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Deliverable files do not match the agreement mode';
  end if;
  update public.submissions set replaced_at = now() where id = v_target.id;
  insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by, replaces_submission_id)
    values (v_request.id, v_agreement.id, v_agreement.version, v_target.version + 1,
      public.marketplace_trim_text(p_payload->>'notes'), p_actor, v_target.id)
    returning * into v_submission;
  v_files := public.marketplace_attach_submission_files(v_submission.id, v_request.id, p_actor, v_files);
  update public.requests set completion_confirmed_by = null,
    version = version + 1, updated_at = now() where id = v_request.id returning * into v_request;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'submission.replace', 'submission', v_submission.id::text,
      jsonb_build_object('submissionVersion', v_submission.version, 'status', v_request.status), p_correlation_id);
  perform public.marketplace_collaboration_notify(v_request.sender_id, 'submission_updated', 'Submission updated',
    'Your collaborator replaced the submitted delivery.', v_request.id,
    'submission_updated:' || v_request.id::text || ':' || v_submission.id::text);
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true,
    'submission', to_jsonb(v_submission) || jsonb_build_object('files', v_files), 'requestVersion', v_request.version));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Submission fields are invalid';
end;
$$;

-- Two-sided completion. The provider confirms first (request stays submitted and
-- records completion_confirmed_by); only then may the owner complete. Neither a
-- moderator nor any other account can act for a participant.
create function public.marketplace_request_complete(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_submission public.submissions%rowtype;
  v_result jsonb;
  v_body jsonb;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_request_complete');
  perform public.marketplace_validate_completion_payload(p_payload);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_request from public.requests where id = (p_payload->>'requestId')::uuid for update;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Request not found'; end if;
  if v_request.sender_id <> p_actor and v_request.recipient_user_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: Only the two participants can complete this collaboration';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then
    v_body := v_result->'body'->'request';
    if v_request.version <> (v_body->>'version')::integer
      or v_request.status::text <> (v_body->>'status')
      or coalesce(v_request.completion_confirmed_by::text, '') <> coalesce(v_body->>'completion_confirmed_by', '') then
      raise exception using errcode = 'P0001', message = 'version_conflict: The request changed after this action was applied';
    end if;
    return v_result;
  end if;
  if v_request.version <> (p_payload->'expectedVersion')::integer then
    raise exception using errcode = 'P0001', message = 'version_conflict: The request changed before this action was applied';
  end if;
  if v_request.status <> 'submitted' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Completion requires submitted work';
  end if;
  if v_request.cancellation_requested_by is not null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Resolve the pending cancellation before completing work';
  end if;
  select * into v_submission from public.submissions
    where request_id = v_request.id and replaced_at is null for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'invalid_transition: The current submission is no longer available';
  end if;
  if p_actor = v_request.recipient_user_id then
    if v_request.completion_confirmed_by is not null then
      raise exception using errcode = 'P0001', message = 'invalid_transition: Completion is already awaiting the owner';
    end if;
    update public.requests set completion_confirmed_by = p_actor, version = version + 1, updated_at = now()
      where id = v_request.id returning * into v_request;
    insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
      values (p_actor, 'request.completion_confirmed', 'request', v_request.id::text,
        jsonb_build_object('status', v_request.status, 'version', v_request.version), p_correlation_id);
    perform public.marketplace_collaboration_notify(v_request.sender_id, 'completion_requested', 'Completion confirmed',
      'Your collaborator marked the work complete. Confirm completion to close the collaboration.', v_request.id,
      'completion_requested:' || v_request.id::text || ':' || v_request.version::text);
    v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true,
      'request', to_jsonb(v_request), 'requestVersion', v_request.version, 'awaitingOwnerConfirmation', true));
  else
    if v_request.completion_confirmed_by is distinct from v_request.recipient_user_id then
      raise exception using errcode = 'P0001', message = 'invalid_transition: The provider must confirm completion first';
    end if;
    update public.requests set status = 'completed', completion_confirmed_by = null, cancellation_requested_by = null,
      version = version + 1, updated_at = now() where id = v_request.id returning * into v_request;
    insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
      values (p_actor, 'request.completed', 'request', v_request.id::text,
        jsonb_build_object('status', v_request.status, 'version', v_request.version), p_correlation_id);
    -- Analytics stay anonymous: request identity only, never the acting user.
    insert into public.analytics_events (name, properties)
      values ('collaboration_completed', jsonb_build_object('requestId', v_request.id::text));
    perform public.marketplace_collaboration_notify(v_request.recipient_user_id, 'collaboration_completed', 'Collaboration completed',
      'The owner confirmed completion. The collaboration is closed.', v_request.id,
      'collaboration_completed:' || v_request.id::text || ':' || v_request.version::text);
    v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true,
      'request', to_jsonb(v_request), 'requestVersion', v_request.version));
  end if;
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Completion fields are invalid';
end;
$$;

revoke all on function public.marketplace_normalize_agreement_terms(jsonb),
  public.marketplace_validate_agreement_terms(jsonb,text),
  public.marketplace_validate_agreement_payload(jsonb),
  public.marketplace_validate_submission_payload(jsonb,boolean),
  public.marketplace_validate_completion_payload(jsonb),
  public.marketplace_attach_submission_files(uuid,uuid,uuid,jsonb),
  public.marketplace_agreement_sign(uuid,text,text,text,jsonb,text),
  public.marketplace_agreement_amend(uuid,text,text,text,jsonb,text),
  public.marketplace_submission_create(uuid,text,text,text,jsonb,text),
  public.marketplace_submission_replace(uuid,text,text,text,jsonb,text),
  public.marketplace_request_complete(uuid,text,text,text,jsonb,text)
  from public, anon, authenticated;
grant execute on function public.marketplace_normalize_agreement_terms(jsonb),
  public.marketplace_validate_agreement_terms(jsonb,text),
  public.marketplace_validate_agreement_payload(jsonb),
  public.marketplace_validate_submission_payload(jsonb,boolean),
  public.marketplace_validate_completion_payload(jsonb),
  public.marketplace_attach_submission_files(uuid,uuid,uuid,jsonb),
  public.marketplace_agreement_sign(uuid,text,text,text,jsonb,text),
  public.marketplace_agreement_amend(uuid,text,text,text,jsonb,text),
  public.marketplace_submission_create(uuid,text,text,text,jsonb,text),
  public.marketplace_submission_replace(uuid,text,text,text,jsonb,text),
  public.marketplace_request_complete(uuid,text,text,text,jsonb,text)
  to service_role;
