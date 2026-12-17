-- =====================================================================
-- Family Christmas List — Supabase schema (v2: several families)
--
-- Run the whole file in Supabase > SQL Editor. Safe to run again: it never
-- wipes data. It also upgrades a v1 database (one family, one passcode):
-- before running it on v1, set the old passcode so the first family keeps it:
--   select set_config('xmas.v1_family_name', 'Daoust', false),
--          set_config('xmas.v1_family_code', '1234',   false);
--
-- Security model
--   * RLS is ON for every table with NO policies, and API roles have no
--     table privileges: the public key cannot read or write any table.
--   * The website only calls the SECURITY DEFINER functions in "public".
--     Each checks a family code, an invite or a session token first.
--   * Helpers live in "private", which the API does not expose.
--   * Session and invite tokens are stored as SHA-256 hashes only.
--   * Wrong codes and PINs are throttled per person and per IP address.
--   * An item's owner never receives claim information about it.
--   * Email sending functions are callable by the service role only
--     (used by the send-emails Edge Function).
-- =====================================================================

create extension if not exists pgcrypto with schema extensions;

create schema if not exists private;
revoke all on schema private from public;

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------

create table if not exists public.members (
  id              bigint generated always as identity primary key,
  name            text not null check (length(btrim(name)) between 1 and 60),
  pin_hash        text,
  is_admin        boolean not null default false,
  failed_attempts int not null default 0,
  locked_until    timestamptz,
  created_at      timestamptz not null default now()
);
alter table public.members add column if not exists email        text;
alter table public.members add column if not exists notify_email boolean not null default true;
alter table public.members add column if not exists lock_count   int not null default 0;
create unique index if not exists members_name_unique  on public.members (lower(btrim(name)));
create unique index if not exists members_email_unique on public.members (lower(email)) where email is not null;

create table if not exists public.families (
  id         bigint generated always as identity primary key,
  name       text not null check (length(btrim(name)) between 1 and 60),
  code       text not null check (code ~ '^[0-9]{4,8}$'),   -- the family code people type to log in
  created_at timestamptz not null default now()
);
create unique index if not exists families_name_unique on public.families (lower(btrim(name)));
create unique index if not exists families_code_unique on public.families (code);

create table if not exists public.family_members (
  family_id bigint not null references public.families(id) on delete cascade,
  member_id bigint not null references public.members(id)  on delete cascade,
  added_at  timestamptz not null default now(),
  primary key (family_id, member_id)
);
create index if not exists family_members_member_idx on public.family_members (member_id);

create table if not exists public.settings (
  id     int primary key default 1 check (id = 1),
  season int not null default extract(year from now())::int
);

-- Created by the v1 upgrade below when an old sessions table exists.
create table if not exists public.sessions (
  token_hash text primary key,
  member_id  bigint not null references public.members(id)  on delete cascade,
  family_id  bigint not null references public.families(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists public.items (
  id               bigint generated always as identity primary key,
  owner_id         bigint not null references public.members(id) on delete cascade,
  name             text not null,
  name_normalized  text not null,
  link             text,
  price            numeric(10,2),
  size_color       text,
  priority         text check (priority in ('high','medium','low')),
  notes            text,
  removed_by_owner boolean not null default false,
  season           int not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
-- One item per normalized name per owner per season (what re-upload matches on).
create unique index if not exists items_owner_season_name
  on public.items (owner_id, season, name_normalized);

create table if not exists public.claims (
  id         bigint generated always as identity primary key,
  item_id    bigint not null unique references public.items(id) on delete cascade, -- one claimer per item
  claimer_id bigint not null references public.members(id) on delete cascade,
  bought     boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists claims_claimer_idx on public.claims (claimer_id);

-- Invite links emailed to people. They pick the family and the person for
-- you; they never skip the PIN.
create table if not exists public.invites (
  id         bigint generated always as identity primary key,
  token_hash text not null unique,
  member_id  bigint not null references public.members(id)  on delete cascade,
  family_id  bigint not null references public.families(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- Emails waiting to be sent by the send-emails Edge Function.
create table if not exists public.email_outbox (
  id         bigint generated always as identity primary key,
  to_email   text not null,
  kind       text not null check (kind in ('invite', 'item_removed')),
  payload    jsonb not null default '{}'::jsonb,
  status     text not null default 'queued' check (status in ('queued', 'sending', 'sent', 'failed')),
  attempts   int not null default 0,
  last_error text,
  locked_at  timestamptz,
  created_at timestamptz not null default now(),
  sent_at    timestamptz
);
create index if not exists email_outbox_pending_idx on public.email_outbox (id) where status in ('queued', 'sending');

-- Failed code/PIN guesses per IP address.
create table if not exists public.auth_throttle (
  key           text primary key,
  fails         int not null default 0,
  window_start  timestamptz not null default now(),
  blocked_until timestamptz
);

-- ---------------------------------------------------------------------
-- Upgrade from v1 (one family, one passcode in settings)
-- ---------------------------------------------------------------------

do $upgrade$
declare
  old_hash text;
  fam_name text := coalesce(nullif(btrim(current_setting('xmas.v1_family_name', true)), ''), 'Family');
  fam_code text := nullif(btrim(current_setting('xmas.v1_family_code', true)), '');
  fam_id   bigint;
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'settings' and column_name = 'passcode_hash') then
    return;   -- already v2, or a fresh install
  end if;

  execute 'select passcode_hash from public.settings where id = 1' into old_hash;
  if fam_code is null then
    raise exception 'v1 upgrade: set xmas.v1_family_code to the current passcode first (see top of file)';
  end if;
  if old_hash is not null and extensions.crypt(lower(fam_code), old_hash) <> old_hash then
    raise exception 'v1 upgrade: xmas.v1_family_code does not match the current passcode';
  end if;

  insert into public.families (name, code) values (fam_name, fam_code) returning id into fam_id;
  insert into public.family_members (family_id, member_id) select fam_id, id from public.members;

  -- Sessions: keep everyone logged in, but store only a hash of each token.
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'sessions' and column_name = 'token') then
    alter table public.sessions add column token_hash text;
    alter table public.sessions add column family_id bigint references public.families(id) on delete cascade;
    update public.sessions set token_hash = encode(extensions.digest(token, 'sha256'), 'hex'), family_id = fam_id;
    alter table public.sessions drop constraint sessions_pkey;
    alter table public.sessions drop column token;
    alter table public.sessions alter column token_hash set not null;
    alter table public.sessions alter column family_id set not null;
    alter table public.sessions add primary key (token_hash);
  end if;

  alter table public.settings drop column passcode_hash;
  raise notice 'Upgraded to v2: family "%" created with all % members', fam_name,
    (select count(*) from public.family_members where family_id = fam_id);
end $upgrade$;

create index if not exists sessions_member_idx on public.sessions (member_id);

-- Lock every table: RLS on, no policies, no privileges for API roles.
alter table public.members        enable row level security;
alter table public.families       enable row level security;
alter table public.family_members enable row level security;
alter table public.settings       enable row level security;
alter table public.sessions       enable row level security;
alter table public.items          enable row level security;
alter table public.claims         enable row level security;
alter table public.invites        enable row level security;
alter table public.email_outbox   enable row level security;
alter table public.auth_throttle  enable row level security;

revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

-- ---------------------------------------------------------------------
-- Private helpers (not callable through the API)
-- ---------------------------------------------------------------------

-- lowercase, strip punctuation, collapse spaces, trim
create or replace function private.normalize(p text) returns text
language sql immutable as $$
  select coalesce(
    nullif(btrim(regexp_replace(regexp_replace(lower(coalesce(p, '')), '[[:punct:]]', '', 'g'), '\s+', ' ', 'g')), ''),
    lower(btrim(coalesce(p, '')))
  );
$$;

create or replace function private.clean_text(p text, maxlen int) returns text
language sql immutable as $$
  select nullif(left(btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g')), maxlen), '');
$$;

-- Notes keep their line breaks.
create or replace function private.clean_notes(p text) returns text
language sql immutable as $$
  select nullif(left(btrim(coalesce(p, '')), 1000), '');
$$;

create or replace function private.clean_link(p text) returns text
language plpgsql immutable as $$
declare v text := nullif(left(btrim(coalesce(p, '')), 2000), '');
begin
  if v is null then return null; end if;
  if v !~* '^[a-z][a-z0-9+.-]*:' then v := 'https://' || v; end if;
  return v;
end $$;

create or replace function private.clean_price(p text) returns numeric
language plpgsql immutable as $$
declare v text := regexp_replace(coalesce(p, ''), '[^0-9.,]', '', 'g');
begin
  if v = '' then return null; end if;
  if position('.' in v) = 0 then v := replace(v, ',', '.');   -- "24,99" (French)
  else v := replace(v, ',', '');                                  -- "1,299.99"
  end if;
  return least(round(v::numeric, 2), 99999999.99);
exception when others then
  return null;
end $$;

create or replace function private.clean_priority(p text) returns text
language sql immutable as $$
  select case lower(btrim(coalesce(p, '')))
    when 'high' then 'high' when 'h' then 'high' when '1' then 'high'
    when 'haute' then 'high' when 'élevée' then 'high' when 'elevee' then 'high'
    when 'medium' then 'medium' when 'med' then 'medium' when 'm' then 'medium' when '2' then 'medium'
    when 'moyenne' then 'medium'
    when 'low' then 'low' when 'l' then 'low' when '3' then 'low' when 'basse' then 'low'
    else null end;
$$;

-- Returns a clean lowercase email, or raises E_BAD_EMAIL.
create or replace function private.clean_email(p text) returns text
language plpgsql immutable as $$
declare v text := lower(btrim(coalesce(p, '')));
begin
  if v = '' then return null; end if;
  if length(v) > 200 or v !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'E_BAD_EMAIL'; end if;
  return v;
end $$;

create or replace function private.clean_code(p text) returns text
language sql immutable as $$
  select regexp_replace(coalesce(p, ''), '\s', '', 'g');
$$;

create or replace function private.sha256(p text) returns text
language sql immutable as $$
  select encode(extensions.digest(coalesce(p, ''), 'sha256'), 'hex');
$$;

create or replace function private.current_season() returns int
language sql stable as $$
  select season from public.settings where id = 1;
$$;

create or replace function private.priority_rank(p text) returns int
language sql immutable as $$
  select case p when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end;
$$;

-- ---- throttling ------------------------------------------------------

-- The caller's IP address as seen by the API gateway (or 'unknown').
create or replace function private.client_ip() returns text
language plpgsql stable as $$
declare h json;
begin
  begin
    h := nullif(current_setting('request.headers', true), '')::json;
  exception when others then
    h := null;
  end;
  return coalesce(nullif(h->>'cf-connecting-ip', ''),
                  nullif(btrim(split_part(coalesce(h->>'x-forwarded-for', ''), ',', 1)), ''),
                  'unknown');
end $$;

-- Minutes left on a block for this key, or 0.
create or replace function private.throttle_wait(p_key text) returns int
language sql stable as $$
  select coalesce((select ceil(extract(epoch from (blocked_until - now())) / 60)::int
                     from public.auth_throttle where key = p_key and blocked_until > now()), 0);
$$;

-- Count a failure; block the key for 15 minutes after p_max failures in 15 minutes.
create or replace function private.throttle_fail(p_key text, p_max int) returns void
language plpgsql as $$
begin
  insert into public.auth_throttle as t (key, fails, window_start) values (p_key, 1, now())
  on conflict (key) do update set
    fails        = case when t.window_start < now() - interval '15 minutes' then 1 else t.fails + 1 end,
    window_start = case when t.window_start < now() - interval '15 minutes' then now() else t.window_start end;
  update public.auth_throttle set blocked_until = now() + interval '15 minutes', fails = 0, window_start = now()
   where key = p_key and fails >= p_max;
  delete from public.auth_throttle where window_start < now() - interval '1 day'
                                     and (blocked_until is null or blocked_until < now());
end $$;

-- Codes are short, so guessing is limited per IP address. Requests with no
-- known address share one bucket, with a higher limit.
create or replace function private.ip_key(p_kind text) returns text
language sql stable as $$
  select p_kind || ':' || private.client_ip();
$$;

create or replace function private.ip_limit(p_kind text) returns int
language sql stable as $$
  select case when private.client_ip() = 'unknown' then 60
              when p_kind = 'code' then 10 else 20 end;
$$;

-- Looks up a family by code. Returns {family_id} or {error}.
-- Never raises, so the failure count is saved.
create or replace function private.open_family(p_code text) returns jsonb
language plpgsql as $$
declare k text := private.ip_key('code');
        wait int := private.throttle_wait(k);
        fid bigint;
begin
  if wait > 0 then return jsonb_build_object('error', 'E_TOO_MANY_TRIES', 'minutes', wait); end if;
  select id into fid from public.families where code = private.clean_code(p_code);
  if fid is null then
    perform private.throttle_fail(k, private.ip_limit('code'));
    perform pg_sleep(0.5);
    return jsonb_build_object('error', 'E_BAD_PASSCODE');
  end if;
  return jsonb_build_object('family_id', fid);
end $$;

-- Checks a member's PIN with per-person locking (10 min, then longer) and
-- per-IP throttling. Returns null when correct, else {error,...}. Never raises.
create or replace function private.check_pin(p_member_id bigint, p_pin text) returns jsonb
language plpgsql as $$
declare m public.members;
        k text := private.ip_key('pin');
        wait int := private.throttle_wait(k);
        tries int;
        mins int;
begin
  if wait > 0 then return jsonb_build_object('error', 'E_TOO_MANY_TRIES', 'minutes', wait); end if;
  select * into m from public.members where id = p_member_id for update;
  if not found then return jsonb_build_object('error', 'E_NO_MEMBER'); end if;
  if m.pin_hash is null then return jsonb_build_object('error', 'E_NO_PIN'); end if;
  if m.locked_until is not null and m.locked_until > now() then
    return jsonb_build_object('error', 'E_LOCKED',
      'minutes', ceil(extract(epoch from (m.locked_until - now())) / 60));
  end if;
  if p_pin is null or extensions.crypt(p_pin, m.pin_hash) <> m.pin_hash then
    perform private.throttle_fail(k, private.ip_limit('pin'));
    tries := m.failed_attempts + 1;
    if tries >= 5 then
      mins := least(10 * power(3, m.lock_count)::int, 1440);   -- 10 min, 30 min, 1.5 h, ... max 1 day
      update public.members set failed_attempts = 0, lock_count = lock_count + 1,
                                locked_until = now() + make_interval(mins => mins)
       where id = m.id;
      return jsonb_build_object('error', 'E_LOCKED', 'minutes', mins);
    end if;
    update public.members set failed_attempts = tries where id = m.id;
    return jsonb_build_object('error', 'E_BAD_PIN', 'attempts_left', 5 - tries);
  end if;
  update public.members set failed_attempts = 0, lock_count = 0, locked_until = null where id = m.id;
  return null;
end $$;

-- ---- sessions --------------------------------------------------------

create or replace function private.in_family(p_member bigint, p_family bigint) returns boolean
language sql stable as $$
  select exists (select 1 from public.family_members where member_id = p_member and family_id = p_family);
$$;

-- The caller's session: (member_id, family_id). Raises E_SESSION if the token
-- is unknown, expired, or the person was removed from that family.
create or replace function private.session(p_token text, out member_id bigint, out family_id bigint)
language plpgsql stable as $$
begin
  select s.member_id, s.family_id into member_id, family_id
    from public.sessions s
    join public.family_members fm on fm.member_id = s.member_id and fm.family_id = s.family_id
   where s.token_hash = private.sha256(p_token) and s.expires_at > now();
  if member_id is null then raise exception 'E_SESSION'; end if;
end $$;

create or replace function private.member_from_token(p_token text) returns bigint
language sql stable as $$
  select member_id from private.session(p_token);
$$;

create or replace function private.require_admin(p_token text) returns bigint
language plpgsql stable as $$
declare mid bigint := private.member_from_token(p_token);
begin
  if not exists (select 1 from public.members where id = mid and is_admin) then
    raise exception 'E_NOT_ADMIN';
  end if;
  return mid;
end $$;

create or replace function private.session_info(p_member bigint, p_family bigint) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'member', jsonb_build_object('id', m.id, 'name', m.name, 'is_admin', m.is_admin,
                                 'email', m.email, 'notify_email', m.notify_email),
    'family', (select jsonb_build_object('id', f.id, 'name', f.name) from public.families f where f.id = p_family),
    'families', coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'name', f.name) order by lower(f.name))
                            from public.families f join public.family_members fm on fm.family_id = f.id
                           where fm.member_id = m.id), '[]'::jsonb))
  from public.members m where m.id = p_member;
$$;

create or replace function private.new_session(p_member bigint, p_family bigint) returns jsonb
language plpgsql as $$
declare tok text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  delete from public.sessions where expires_at < now();
  insert into public.sessions (token_hash, member_id, family_id, expires_at)
  values (private.sha256(tok), p_member, p_family, now() + interval '365 days');
  return jsonb_build_object('token', tok) || private.session_info(p_member, p_family);
end $$;

-- ---- items -----------------------------------------------------------

-- The owner's view of their own list: NO claim info, NO removed items.
create or replace function private.my_list(p_owner bigint) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', i.id, 'name', i.name, 'link', i.link, 'price', i.price,
           'size_color', i.size_color, 'priority', i.priority, 'notes', i.notes)
         order by private.priority_rank(i.priority), i.created_at, i.id), '[]'::jsonb)
    from public.items i
   where i.owner_id = p_owner
     and i.season = private.current_season()
     and not i.removed_by_owner;
$$;

-- Owner removes an item: delete if unclaimed, otherwise hide it from the owner
-- (the claimer keeps seeing it, and is emailed by the items trigger).
create or replace function private.remove_item(p_item_id bigint) returns void
language plpgsql as $$
begin
  perform 1 from public.items where id = p_item_id for update;
  if exists (select 1 from public.claims where item_id = p_item_id) then
    update public.items set removed_by_owner = true, updated_at = now() where id = p_item_id;
  else
    delete from public.items where id = p_item_id;
  end if;
end $$;

-- Write the editable fields of an item from a JSON object. Clears removed_by_owner
-- (re-adding a removed item restores it and keeps its claim).
create or replace function private.write_item(p_item_id bigint, p jsonb) returns void
language plpgsql as $$
declare n text := private.clean_text(p->>'name', 200);
begin
  update public.items set
    name             = n,
    name_normalized  = private.normalize(n),
    link             = private.clean_link(p->>'link'),
    price            = private.clean_price(p->>'price'),
    size_color       = private.clean_text(p->>'size_color', 200),
    priority         = private.clean_priority(p->>'priority'),
    notes            = private.clean_notes(p->>'notes'),
    removed_by_owner = false,
    updated_at       = now()
  where id = p_item_id;
end $$;

create or replace function private.insert_item(p_owner bigint, p jsonb) returns bigint
language plpgsql as $$
declare n text := private.clean_text(p->>'name', 200);
        new_id bigint;
begin
  insert into public.items (owner_id, season, name, name_normalized, link, price,
                            size_color, priority, notes)
  values (p_owner, private.current_season(), n, private.normalize(n),
          private.clean_link(p->>'link'), private.clean_price(p->>'price'),
          private.clean_text(p->>'size_color', 200), private.clean_priority(p->>'priority'),
          private.clean_notes(p->>'notes'))
  returning id into new_id;
  return new_id;
end $$;

-- ---- email -----------------------------------------------------------

-- Creates an invite link for (member, family) and queues the email.
-- Returns false if the person has no email address.
create or replace function private.queue_invite(p_member bigint, p_family bigint) returns boolean
language plpgsql as $$
declare m public.members;
        f public.families;
        tok text := encode(extensions.gen_random_bytes(24), 'hex');
begin
  select * into m from public.members where id = p_member;
  select * into f from public.families where id = p_family;
  if m.email is null or f.id is null then return false; end if;
  delete from public.invites where member_id = p_member and family_id = p_family;   -- older links stop working
  insert into public.invites (token_hash, member_id, family_id, expires_at)
  values (private.sha256(tok), p_member, p_family, now() + interval '60 days');
  insert into public.email_outbox (to_email, kind, payload)
  values (m.email, 'invite', jsonb_build_object(
    'member_name', m.name, 'family_name', f.name, 'family_code', f.code,
    'has_pin', m.pin_hash is not null, 'token', tok));
  return true;
end $$;

-- Trigger: when an owner removes an item someone claimed, tell the claimer.
create or replace function private.on_item_removed() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  insert into public.email_outbox (to_email, kind, payload)
  select cm.email, 'item_removed', jsonb_build_object(
           'claimer_name', cm.name, 'owner_name', o.name,
           'item_name', new.name, 'link', new.link, 'bought', c.bought)
    from public.claims c
    join public.members cm on cm.id = c.claimer_id
    join public.members o  on o.id = new.owner_id
   where c.item_id = new.id and cm.email is not null and cm.notify_email;
  return new;
end $$;

drop trigger if exists item_removed_notify on public.items;
create trigger item_removed_notify
  after update of removed_by_owner on public.items
  for each row when (new.removed_by_owner and not old.removed_by_owner)
  execute function private.on_item_removed();

revoke all on all functions in schema private from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Remove API functions that no longer exist in v2
-- ---------------------------------------------------------------------

drop function if exists public.admin_list_members(text);
drop function if exists public.admin_add_member(text, text);
drop function if exists public.admin_rename_member(text, bigint, text);
drop function if exists public.admin_set_passcode(text, text);
drop function if exists private.check_passcode(text);
drop function if exists private.new_session(bigint);

-- ---------------------------------------------------------------------
-- Login
-- ---------------------------------------------------------------------

-- Family code -> {family: {id, name}, members: [{id, name, has_pin}]}
create or replace function public.find_family(p_passcode text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare r jsonb := private.open_family(p_passcode);
        fid bigint := (r->>'family_id')::bigint;
begin
  if fid is null then return r; end if;
  return jsonb_build_object(
    'family', (select jsonb_build_object('id', id, 'name', name) from families where id = fid),
    'members', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'has_pin', m.pin_hash is not null)
                       order by lower(m.name))
        from members m join family_members fm on fm.member_id = m.id
       where fm.family_id = fid), '[]'::jsonb));
end $$;

-- Legacy (v1 website): same as find_family but returns only the names.
create or replace function public.list_members(p_passcode text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare r jsonb := public.find_family(p_passcode);
begin
  return coalesce(r->'members', r);
end $$;

-- Wrong code/PIN returns {error: ...} instead of raising, so failure counts are saved.
create or replace function public.login(p_passcode text, p_member_id bigint, p_pin text)
returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare r jsonb := private.open_family(p_passcode);
        fid bigint := (r->>'family_id')::bigint;
begin
  if fid is null then return r; end if;
  if not private.in_family(p_member_id, fid) then return jsonb_build_object('error', 'E_NO_MEMBER'); end if;
  r := private.check_pin(p_member_id, p_pin);
  if r is not null then return r; end if;
  return private.new_session(p_member_id, fid);
end $$;

-- First login for a person: set their PIN (only allowed when none is set).
create or replace function public.set_pin(p_passcode text, p_member_id bigint, p_pin text)
returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare r jsonb := private.open_family(p_passcode);
        fid bigint := (r->>'family_id')::bigint;
begin
  if fid is null then return r; end if;
  if not private.in_family(p_member_id, fid) then return jsonb_build_object('error', 'E_NO_MEMBER'); end if;
  if p_pin is null or p_pin !~ '^[0-9]{4}$' then return jsonb_build_object('error', 'E_PIN_FORMAT'); end if;
  update members set pin_hash = crypt(p_pin, gen_salt('bf')), failed_attempts = 0, lock_count = 0, locked_until = null
   where id = p_member_id and pin_hash is null;
  if not found then return jsonb_build_object('error', 'E_PIN_ALREADY_SET'); end if;
  return private.new_session(p_member_id, fid);
end $$;

-- What an invite link is for: {member_name, family_name, has_pin} or {error}.
create or replace function public.invite_info(p_invite text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare i invites;
begin
  select * into i from invites where token_hash = private.sha256(p_invite) and expires_at > now();
  if not found then return jsonb_build_object('error', 'E_INVITE_INVALID'); end if;
  return (select jsonb_build_object('member_name', m.name, 'family_name', f.name, 'has_pin', m.pin_hash is not null)
            from members m, families f where m.id = i.member_id and f.id = i.family_id);
end $$;

-- Log in through an invite link: sets the PIN if the person has none,
-- otherwise checks it.
create or replace function public.accept_invite(p_invite text, p_pin text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare i invites;
        r jsonb;
begin
  select * into i from invites where token_hash = private.sha256(p_invite) and expires_at > now();
  if not found then return jsonb_build_object('error', 'E_INVITE_INVALID'); end if;
  if not private.in_family(i.member_id, i.family_id) then return jsonb_build_object('error', 'E_INVITE_INVALID'); end if;
  if exists (select 1 from members where id = i.member_id and pin_hash is null) then
    if p_pin is null or p_pin !~ '^[0-9]{4}$' then return jsonb_build_object('error', 'E_PIN_FORMAT'); end if;
    update members set pin_hash = crypt(p_pin, gen_salt('bf')), failed_attempts = 0, lock_count = 0, locked_until = null
     where id = i.member_id;
  else
    r := private.check_pin(i.member_id, p_pin);
    if r is not null then return r; end if;
  end if;
  return private.new_session(i.member_id, i.family_id);
end $$;

create or replace function public.logout(p_token text) returns void
language sql security definer set search_path = public, extensions, pg_temp as $$
  delete from sessions where token_hash = private.sha256(p_token);
$$;

-- Validates a saved session: {member, family, families}.
create or replace function public.get_session(p_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s record := private.session(p_token);
begin
  return private.session_info(s.member_id, s.family_id);
end $$;

-- People in several families switch which one they are looking at.
create or replace function public.switch_family(p_token text, p_family_id bigint) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s record := private.session(p_token);
begin
  if not private.in_family(s.member_id, p_family_id) then raise exception 'E_NOT_FOUND'; end if;
  update sessions set family_id = p_family_id where token_hash = private.sha256(p_token);
  return private.session_info(s.member_id, p_family_id);
end $$;

create or replace function public.change_pin(p_token text, p_old_pin text, p_new_pin text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare me bigint := private.member_from_token(p_token);
        r jsonb;
begin
  if p_new_pin is null or p_new_pin !~ '^[0-9]{4}$' then return jsonb_build_object('error', 'E_PIN_FORMAT'); end if;
  r := private.check_pin(me, p_old_pin);
  if r is not null then return r; end if;
  update members set pin_hash = crypt(p_new_pin, gen_salt('bf')) where id = me;
  delete from sessions where member_id = me and token_hash <> private.sha256(p_token);   -- log out other devices
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.update_my_account(p_token text, p_email text, p_notify_email boolean) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s record := private.session(p_token);
begin
  update members set email = private.clean_email(p_email), notify_email = coalesce(p_notify_email, true)
   where id = s.member_id;
  return private.session_info(s.member_id, s.family_id);
exception when unique_violation then
  raise exception 'E_EMAIL_TAKEN';
end $$;

-- ---------------------------------------------------------------------
-- Own list
-- ---------------------------------------------------------------------

-- Everyone else in the caller's current family, with item counts.
create or replace function public.get_members(p_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s record := private.session(p_token);
        v_season int := private.current_season();
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', m.id, 'name', m.name,
             'item_count', (select count(*) from items i
                             where i.owner_id = m.id and i.season = v_season and not i.removed_by_owner),
             'claimed_count', (select count(*) from items i join claims c on c.item_id = i.id
                                where i.owner_id = m.id and i.season = v_season and not i.removed_by_owner))
           order by lower(m.name))
      from members m join family_members fm on fm.member_id = m.id
     where fm.family_id = s.family_id and m.id <> s.member_id), '[]'::jsonb);
end $$;

create or replace function public.get_my_list(p_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  return private.my_list(private.member_from_token(p_token));
end $$;

-- Re-upload merge: update matching items (claims kept), add new ones, and
-- remove missing ones (deleted if unclaimed, hidden from owner if claimed).
create or replace function public.upsert_my_list(p_token text, p_items jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare me bigint := private.member_from_token(p_token);
        s int := private.current_season();
        r jsonb;
        n text;
        existing_id bigint;
        kept bigint[] := '{}';
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' then raise exception 'E_BAD_INPUT'; end if;
  if jsonb_array_length(p_items) > 300 then raise exception 'E_TOO_MANY'; end if;

  -- Lock this owner's items so a claim can't slip in between check and delete.
  perform 1 from items where owner_id = me and season = s for update;

  for r in select value from jsonb_array_elements(p_items) loop
    n := private.clean_text(r->>'name', 200);
    continue when n is null;

    select id into existing_id from items
     where owner_id = me and season = s and name_normalized = private.normalize(n);

    if existing_id is not null then
      continue when existing_id = any(kept);          -- duplicate row in file: first one wins
      perform private.write_item(existing_id, r);     -- update fields, keep claim, un-remove
    else
      existing_id := private.insert_item(me, r);
    end if;
    kept := kept || existing_id;
  end loop;

  delete from items i
   where i.owner_id = me and i.season = s and not (i.id = any(kept))
     and not exists (select 1 from claims c where c.item_id = i.id);
  update items set removed_by_owner = true, updated_at = now()
   where owner_id = me and season = s and not (id = any(kept)) and not removed_by_owner;

  return private.my_list(me);
end $$;

create or replace function public.add_item(p_token text, p_item jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare me bigint := private.member_from_token(p_token);
        n text := private.clean_text(p_item->>'name', 200);
        ex items;
begin
  if n is null then raise exception 'E_NAME_REQUIRED'; end if;
  if (select count(*) from items where owner_id = me and season = private.current_season()) >= 300 then
    raise exception 'E_TOO_MANY';
  end if;
  select * into ex from items
   where owner_id = me and season = private.current_season() and name_normalized = private.normalize(n)
   for update;
  if found then
    if not ex.removed_by_owner then raise exception 'E_DUPLICATE'; end if;
    perform private.write_item(ex.id, p_item);       -- re-add: restore, keep claim
  else
    perform private.insert_item(me, p_item);
  end if;
  return private.my_list(me);
end $$;

create or replace function public.update_item(p_token text, p_item_id bigint, p_item jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare me bigint := private.member_from_token(p_token);
        s int := private.current_season();
        n text := private.clean_text(p_item->>'name', 200);
        cur items;
        other items;
begin
  if n is null then raise exception 'E_NAME_REQUIRED'; end if;
  select * into cur from items
   where id = p_item_id and owner_id = me and season = s and not removed_by_owner
   for update;
  if not found then raise exception 'E_NOT_FOUND'; end if;

  if private.normalize(n) <> cur.name_normalized then
    select * into other from items
     where owner_id = me and season = s and name_normalized = private.normalize(n) and id <> cur.id
     for update;
    if found then
      if not other.removed_by_owner then raise exception 'E_DUPLICATE'; end if;
      -- Renamed to an item they had removed earlier: restore that one (keeping
      -- its claim) and remove the one being edited.
      perform private.write_item(other.id, p_item);
      perform private.remove_item(cur.id);
      return private.my_list(me);
    end if;
  end if;

  perform private.write_item(cur.id, p_item);        -- claim untouched
  return private.my_list(me);
end $$;

create or replace function public.delete_item(p_token text, p_item_id bigint) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare me bigint := private.member_from_token(p_token);
begin
  if not exists (select 1 from items where id = p_item_id and owner_id = me
                  and season = private.current_season() and not removed_by_owner) then
    raise exception 'E_NOT_FOUND';
  end if;
  perform private.remove_item(p_item_id);
  return private.my_list(me);
end $$;

-- ---------------------------------------------------------------------
-- Family lists and claims
-- ---------------------------------------------------------------------

-- Another person's list, if they are in the caller's current family.
-- Claimer names are shown only for claimers in that same family.
create or replace function public.get_family_list(p_token text, p_target_member_id bigint) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s record := private.session(p_token);
        target members;
begin
  if p_target_member_id = s.member_id then raise exception 'E_OWN_LIST'; end if;
  select m.* into target from members m where m.id = p_target_member_id;
  if not found or not private.in_family(target.id, s.family_id) then raise exception 'E_NOT_FOUND'; end if;
  return jsonb_build_object(
    'member', jsonb_build_object('id', target.id, 'name', target.name),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', i.id, 'name', i.name, 'link', i.link, 'price', i.price,
               'size_color', i.size_color, 'priority', i.priority, 'notes', i.notes,
               'removed', i.removed_by_owner,
               'claimed', c.id is not null,
               'claimed_by_me', c.claimer_id is not distinct from s.member_id,
               'claimer_name', case when private.in_family(c.claimer_id, s.family_id) then cm.name end)
             order by private.priority_rank(i.priority), i.created_at, i.id)
        from items i
        left join claims c   on c.item_id = i.id
        left join members cm on cm.id = c.claimer_id
       where i.owner_id = target.id
         and i.season = private.current_season()
         and (not i.removed_by_owner or c.claimer_id = s.member_id)), '[]'::jsonb));
end $$;

create or replace function public.claim_item(p_token text, p_item_id bigint) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s record := private.session(p_token);
        it items;
        new_claim bigint;
        c claims;
begin
  -- FOR SHARE blocks while the owner is editing/removing this item.
  select * into it from items where id = p_item_id and season = private.current_season() for share;
  if not found or it.removed_by_owner or not private.in_family(it.owner_id, s.family_id) then
    raise exception 'E_NOT_FOUND';
  end if;
  if it.owner_id = s.member_id then raise exception 'E_OWN_ITEM'; end if;

  -- The unique index on claims.item_id makes this atomic: exactly one insert wins.
  insert into claims (item_id, claimer_id) values (p_item_id, s.member_id)
  on conflict (item_id) do nothing
  returning id into new_claim;

  if new_claim is null then
    select * into c from claims where item_id = p_item_id;
    return jsonb_build_object('error', 'E_ALREADY_CLAIMED',
      'claimer_name', (select name from members where id = c.claimer_id
                        and private.in_family(c.claimer_id, s.family_id)),
      'claimed_by_me', c.claimer_id = s.member_id);
  end if;
  return jsonb_build_object('ok', true, 'claim_id', new_claim);
end $$;

create or replace function public.unclaim_item(p_token text, p_item_id bigint) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare me bigint := private.member_from_token(p_token);
begin
  delete from claims where item_id = p_item_id and claimer_id = me;
  if not found then raise exception 'E_NOT_YOUR_CLAIM'; end if;
  -- An item the owner removed only lived on for this claim: it can go now.
  delete from items where id = p_item_id and removed_by_owner;
  return jsonb_build_object('ok', true);
end $$;

-- Everything the caller claimed, across all their families.
create or replace function public.get_my_claims(p_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare me bigint := private.member_from_token(p_token);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'claim_id', c.id, 'item_id', i.id, 'bought', c.bought,
             'owner_id', o.id, 'owner_name', o.name,
             'name', i.name, 'link', i.link, 'price', i.price,
             'size_color', i.size_color, 'priority', i.priority, 'notes', i.notes,
             'removed', i.removed_by_owner)
           order by lower(o.name), c.created_at)
      from claims c
      join items i   on i.id = c.item_id
      join members o on o.id = i.owner_id
     where c.claimer_id = me and i.season = private.current_season()), '[]'::jsonb);
end $$;

create or replace function public.set_bought(p_token text, p_claim_id bigint, p_bought boolean) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare me bigint := private.member_from_token(p_token);
begin
  update claims set bought = coalesce(p_bought, false) where id = p_claim_id and claimer_id = me;
  if not found then raise exception 'E_NOT_YOUR_CLAIM'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------
-- Admin (one global admin manages every family)
-- ---------------------------------------------------------------------

create or replace function public.admin_overview(p_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s record := private.session(p_token);
        v_season int := private.current_season();
begin
  perform private.require_admin(p_token);
  return jsonb_build_object(
    'season', v_season,
    'current_family_id', s.family_id,
    'families', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', f.id, 'name', f.name, 'code', f.code,
               'member_count', (select count(*) from family_members fm where fm.family_id = f.id))
             order by lower(f.name))
        from families f), '[]'::jsonb),
    'members', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', m.id, 'name', m.name, 'email', m.email, 'notify_email', m.notify_email,
               'is_admin', m.is_admin, 'is_me', m.id = s.member_id,
               'has_pin', m.pin_hash is not null,
               'locked', m.locked_until is not null and m.locked_until > now(),
               'family_ids', coalesce((select jsonb_agg(fm.family_id order by fm.family_id)
                                         from family_members fm where fm.member_id = m.id), '[]'::jsonb),
               'item_count', (select count(*) from items i
                               where i.owner_id = m.id and i.season = v_season and not i.removed_by_owner))
             order by lower(m.name))
        from members m), '[]'::jsonb),
    'emails', jsonb_build_object(
      'queued', (select count(*) from email_outbox where status in ('queued', 'sending')),
      'failed', (select count(*) from email_outbox where status = 'failed'),
      'recent', coalesce((
        select jsonb_agg(x order by (x->>'id')::bigint desc) from (
          select jsonb_build_object('id', id, 'to', to_email, 'kind', kind, 'status', status,
                                    'error', last_error, 'created_at', created_at, 'sent_at', sent_at) x
            from email_outbox order by id desc limit 15) q), '[]'::jsonb)));
end $$;

-- Create (p_family_id null) or update a family.
create or replace function public.admin_save_family(p_token text, p_family_id bigint, p_name text, p_code text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare n text := private.clean_text(p_name, 60);
        c text := private.clean_code(p_code);
begin
  perform private.require_admin(p_token);
  if n is null then raise exception 'E_NAME_REQUIRED'; end if;
  if c !~ '^[0-9]{4,8}$' then raise exception 'E_CODE_FORMAT'; end if;
  if p_family_id is null then
    insert into families (name, code) values (n, c);
  else
    update families set name = n, code = c where id = p_family_id;
    if not found then raise exception 'E_NOT_FOUND'; end if;
  end if;
  return public.admin_overview(p_token);
exception when unique_violation then
  if exists (select 1 from families where code = c and id is distinct from p_family_id) then
    raise exception 'E_CODE_TAKEN';
  end if;
  raise exception 'E_NAME_TAKEN';
end $$;

create or replace function public.admin_delete_family(p_token text, p_family_id bigint) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s record := private.session(p_token);
begin
  perform private.require_admin(p_token);
  if p_family_id = s.family_id then raise exception 'E_CURRENT_FAMILY'; end if;
  delete from families where id = p_family_id;   -- memberships, sessions, invites go with it
  if not found then raise exception 'E_NOT_FOUND'; end if;
  return public.admin_overview(p_token);
end $$;

-- Create (p_member_id null) or update a person: name, email and families.
-- Families newly added get an invite email when p_send_invites and an email is set.
-- Returns the overview plus 'invites_sent'.
create or replace function public.admin_save_member(p_token text, p_member_id bigint, p_name text, p_email text,
                                                     p_family_ids bigint[], p_send_invites boolean) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s record := private.session(p_token);
        n text := private.clean_text(p_name, 60);
        e text := private.clean_email(p_email);
        fams bigint[] := coalesce((select array_agg(distinct x) from unnest(p_family_ids) x
                                    where exists (select 1 from families where id = x)), '{}');
        mid bigint := p_member_id;
        added bigint[];
        f bigint;
        sent int := 0;
begin
  perform private.require_admin(p_token);
  if n is null then raise exception 'E_NAME_REQUIRED'; end if;
  if mid = s.member_id and not (s.family_id = any(fams)) then raise exception 'E_SELF'; end if;

  if mid is null then
    insert into members (name, email) values (n, e) returning id into mid;
  else
    update members set name = n, email = e where id = mid;
    if not found then raise exception 'E_NOT_FOUND'; end if;
  end if;

  select coalesce(array_agg(x), '{}') into added from unnest(fams) x
   where not private.in_family(mid, x);
  delete from family_members where member_id = mid and not (family_id = any(fams));
  delete from sessions where member_id = mid and not (family_id = any(fams));
  delete from invites  where member_id = mid and not (family_id = any(fams));
  insert into family_members (family_id, member_id) select x, mid from unnest(added) x;

  if coalesce(p_send_invites, false) and e is not null then
    foreach f in array added loop
      if private.queue_invite(mid, f) then sent := sent + 1; end if;
    end loop;
  end if;

  return public.admin_overview(p_token) || jsonb_build_object('invites_sent', sent, 'member_id', mid);
exception when unique_violation then
  if e is not null and exists (select 1 from members where lower(email) = e and id is distinct from mid) then
    raise exception 'E_EMAIL_TAKEN';
  end if;
  raise exception 'E_NAME_TAKEN';
end $$;

create or replace function public.admin_send_invite(p_token text, p_member_id bigint, p_family_id bigint) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  perform private.require_admin(p_token);
  if not private.in_family(p_member_id, p_family_id) then raise exception 'E_NOT_FOUND'; end if;
  if not private.queue_invite(p_member_id, p_family_id) then raise exception 'E_NO_EMAIL'; end if;
  return public.admin_overview(p_token);
end $$;

create or replace function public.admin_remove_member(p_token text, p_member_id bigint) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare me bigint := private.require_admin(p_token);
begin
  if p_member_id = me then raise exception 'E_SELF'; end if;
  -- Items other people removed that only survived for this person's claim.
  delete from items i using claims c
   where c.item_id = i.id and c.claimer_id = p_member_id and i.removed_by_owner;
  delete from members where id = p_member_id;   -- cascades: their items, claims, sessions, memberships
  if not found then raise exception 'E_NOT_FOUND'; end if;
  return public.admin_overview(p_token);
end $$;

create or replace function public.admin_reset_pin(p_token text, p_member_id bigint) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  perform private.require_admin(p_token);
  update members set pin_hash = null, failed_attempts = 0, lock_count = 0, locked_until = null where id = p_member_id;
  if not found then raise exception 'E_NOT_FOUND'; end if;
  delete from sessions where member_id = p_member_id;   -- log them out everywhere
  return public.admin_overview(p_token);
end $$;

create or replace function public.admin_set_admin(p_token text, p_member_id bigint, p_is_admin boolean) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare me bigint := private.require_admin(p_token);
begin
  if p_member_id = me and not p_is_admin then raise exception 'E_SELF'; end if;
  update members set is_admin = coalesce(p_is_admin, false) where id = p_member_id;
  if not found then raise exception 'E_NOT_FOUND'; end if;
  return public.admin_overview(p_token);
end $$;

create or replace function public.admin_clear_claim(p_token text, p_item_id bigint) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  perform private.require_admin(p_token);
  delete from claims where item_id = p_item_id;
  if not found then raise exception 'E_NOT_FOUND'; end if;
  delete from items where id = p_item_id and removed_by_owner;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.admin_retry_emails(p_token text) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  perform private.require_admin(p_token);
  update email_outbox set status = 'queued', attempts = 0, last_error = null where status = 'failed';
  return public.admin_overview(p_token);
end $$;

-- p_mode = 'archive': switch to a new season; old lists and claims are kept
--                     in the database but hidden (switching back restores them).
-- p_mode = 'wipe':    permanently delete every list and claim, then switch season.
create or replace function public.admin_new_year(p_token text, p_mode text, p_season int) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  perform private.require_admin(p_token);
  if p_season is null or p_season < 2000 or p_season > 2200 then raise exception 'E_BAD_SEASON'; end if;
  if p_mode = 'archive' then
    if p_season = private.current_season() then raise exception 'E_BAD_SEASON'; end if;
  elsif p_mode = 'wipe' then
    delete from items;   -- cascades to claims
  else
    raise exception 'E_BAD_INPUT';
  end if;
  update settings set season = p_season where id = 1;
  return public.admin_overview(p_token);
end $$;

-- ---------------------------------------------------------------------
-- Email worker (service role only; used by the send-emails Edge Function)
-- ---------------------------------------------------------------------

-- Takes up to p_limit emails to send. Rows stuck in 'sending' for 10 minutes
-- are retried.
create or replace function public.email_claim_batch(p_limit int) returns setof public.email_outbox
language sql security definer set search_path = public, pg_temp as $$
  update email_outbox o set status = 'sending', attempts = o.attempts + 1, locked_at = now()
   where o.id in (select id from email_outbox
                   where status = 'queued' or (status = 'sending' and locked_at < now() - interval '10 minutes')
                   order by id limit greatest(1, least(p_limit, 50))
                   for update skip locked)
  returning o.*;
$$;

-- Records the result. Invite tokens are scrubbed once the email is out.
create or replace function public.email_mark(p_id bigint, p_ok boolean, p_error text) returns void
language sql security definer set search_path = public, pg_temp as $$
  update email_outbox set
    status     = case when p_ok then 'sent' when attempts >= 5 then 'failed' else 'queued' end,
    sent_at    = case when p_ok then now() end,
    last_error = case when p_ok then null else left(p_error, 500) end,
    payload    = case when p_ok then payload - 'token' else payload end,
    locked_at  = null
   where id = p_id;
$$;

-- ---------------------------------------------------------------------
-- Permissions: the website may call the API functions; only the service
-- role may call the email worker functions.
-- ---------------------------------------------------------------------

revoke execute on all functions in schema public from public;
grant  execute on all functions in schema public to anon, authenticated;
revoke execute on function public.email_claim_batch(int)               from anon, authenticated;
revoke execute on function public.email_mark(bigint, boolean, text)    from anon, authenticated;
grant  execute on function public.email_claim_batch(int)               to service_role;
grant  execute on function public.email_mark(bigint, boolean, text)    to service_role;
grant  usage on schema public to service_role;

-- ---------------------------------------------------------------------
-- Fresh install only: a starting family and an admin account.
-- Roy logs in with family code 0000, sets his PIN, then renames the family
-- and changes the code on the Admin page.
-- ---------------------------------------------------------------------

insert into public.settings (id, season) values (1, extract(year from now())::int) on conflict (id) do nothing;

do $seed$
declare fid bigint; mid bigint;
begin
  if exists (select 1 from public.families) or exists (select 1 from public.members) then return; end if;
  insert into public.families (name, code) values ('My family', '0000') returning id into fid;
  insert into public.members (name, is_admin) values ('Roy', true) returning id into mid;
  insert into public.family_members (family_id, member_id) values (fid, mid);
end $seed$;
